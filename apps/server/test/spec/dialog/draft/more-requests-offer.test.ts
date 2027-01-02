import { afterAll, describe, expect, it } from 'vitest';

import {
  ABOUT_NONE,
  ABOUT_TEA,
  A_BAG,
  FRESH,
  HOW_TO_SEND,
  LAPSED,
  LAPSE_MS,
  NO_ANSWER,
  OFFERS,
  MoreCall,
  askingFor,
  calls,
  freshly,
  unanswerable,
  type Ask,
} from './more-requests-consent-support.js';
import {
  ASK_FOR_ONE,
  TOTAL_QUESTION,
  answerWith,
  askedBy,
  questionOf,
  type Mode,
} from './spoken-consent-support.js';

/*
 * An offer that nobody asked for (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F02 and F05): when a
 * question has no answer in the data, the call says so and offers, in the same message, to ask the
 * cashier. Only a fresh yes or a fresh 1 sends it. Silence lets it lapse after 10 seconds, and any
 * other words drop it without a comment and are answered.
 */

const CALLS = (['staffed', 'solo'] as const).flatMap((mode) =>
  (['event', 'scripted'] as const).flatMap((tracker) =>
    OFFERS.map(
      (ask) => [`${ask.title}, ${mode} call, ${tracker} tracker`, ask, mode, tracker] as const,
    ),
  ),
);

const TOTAL = 'Your current total is one thousand one hundred forty rupees.';

/** The next yes and the next 1 find nothing to answer. */
async function expectNothingWaits(call: MoreCall, sent = 0): Promise<void> {
  expect(call.gate(), 'nothing waits').toBe('none');
  await call.hearOut();
  await call.press('1');
  await call.answer('Yes.');
  await call.silence(3_000);
  await call.press('1');
  expect(call.sent(), 'sent').toBe(sent);
}

describe.each(CALLS)('[T06] %s', (_title, ask, mode, tracker) => {
  it('[T06] 10 seconds of silence after the message: nothing was sent, it is said once, and a yes or a 1 after it finds nothing', async () => {
    const call = await askingFor(ask, mode, tracker);
    await call.hearOut();
    const over = call.now();
    await call.silence(LAPSE_MS - 200);
    call.expectNoneSent('before the 10 seconds are over');
    expect(call.gate(), 'it still waits').toBe('armed');
    expect(call.heard()).not.toContain(LAPSED);
    await call.silence(20_000);
    const lapse = call.timedLines().filter(({ text }) => text === LAPSED);
    expect(lapse).toHaveLength(1);
    expect((lapse[0]?.at ?? 0) - over).toBeGreaterThanOrEqual(LAPSE_MS);
    expect((lapse[0]?.at ?? 0) - over).toBeLessThanOrEqual(LAPSE_MS + 200);
    call.expectNoneSent();
    await expectNothingWaits(call);
    call.expectNoneSent();
  });

  it.each([
    ['over the message', () => Promise.resolve()],
    ['after the message', (call: MoreCall) => call.untilArmed()],
  ] as const)(
    '[T06] another question %s drops it without a comment and is answered, and a yes after that sends nothing',
    async (_when, before) => {
      const call = await askingFor(ask, mode, tracker);
      await before(call);
      await call.speak(TOTAL_QUESTION);
      const heard = call.heard();
      expect(heard).toHaveLength(1);
      expect(heard[0]).toContain(TOTAL);
      expect(heard[0]).not.toMatch(/cancel|sent|ask the cashier/i);
      await expectNothingWaits(call);
      call.expectNoneSent();
      expect(call.lines()).not.toContain(LAPSED);
    },
  );

  it('[T06] a request instead of an answer: the offer goes without a comment, and a fresh yes sends the request alone', async () => {
    const call = await askingFor(ask, mode, tracker);
    await call.untilArmed();
    await call.reads(A_BAG);
    await call.freshYes();
    call.expectSentOnly(A_BAG);
  });

  it('[T06] a second such question replaces the first offer, and a yes sends only the second', async () => {
    const call = await askingFor(ask, mode, tracker);
    await call.untilArmed();
    const bread: Ask = {
      ...ABOUT_TEA,
      words: 'And when does the bread expire?',
      step: unanswerable('bread'),
      question: 'Ask the cashier about the bread?',
      wanted: { kind: 'topic', topic: 'itemQuestion', about: 'BRD' },
    };
    await call.reads(bread);
    call.expectNoneSent();
    await call.freshYes();
    call.expectSentOnly(bread);
  });

  it.each(FRESH)(
    '[T06] the last moment before it lapses: a fresh %s still sends it once',
    async (way) => {
      const call = await askingFor(ask, mode, tracker);
      await call.untilArmed();
      await call.silence(5_000);
      await call.hearOut();
      if (way === '1') await call.press('1');
      else {
        await call.speak('Yes.');
        // The call has asked for the answer meanwhile, so the question can come again first.
        if (call.sent() === 0) await freshly(call, 'yes');
      }
      call.expectSentOnly();
    },
  );
});

/** One message that says that there is no answer, and offers nothing. */
function expectNoOffer(call: MoreCall, heard: readonly string[]): string {
  expect(heard).toHaveLength(1);
  const [line = ''] = heard;
  expect(line).toMatch(/\b(?:don[’']t|do not) have (?:that|this) information\b/i);
  expect(line).not.toMatch(/ask the cashier (?:about|a question)|please say yes|\?/i);
  expect(call.gate()).toBe('none');
  return line;
}

describe.each(['staffed', 'solo'] as const)('[T06] no offer on a %s call', (mode: Mode) => {
  const linkedCall = async (ask: Ask = ABOUT_TEA): Promise<MoreCall> => {
    const call = new MoreCall(ask, mode, 'event');
    await call.linked();
    call.reply(ABOUT_TEA.words, ABOUT_TEA.step);
    return call;
  };

  it.each(FRESH)(
    '[T06] while a request is open: the line says that one is still open, and a %s sends nothing more',
    async (way) => {
      const call = await linkedCall(A_BAG);
      await call.reads();
      await freshly(call, '1');
      await call.hearOut();
      call.expectSentOnly();
      call.heard();
      await call.speak(ABOUT_TEA.words);
      const line = expectNoOffer(call, call.heard());
      expect(line).toMatch(/\brequest\b.*\b(?:still|already) open\b/i);
      await call.hearOut();
      if (way === '1') await call.press('1');
      else await call.answer('Yes.');
      await call.silence(3_000);
      call.expectSentOnly(A_BAG);
    },
  );

  it.each(OFFERS.map((ask) => [ask.title, ask] as const))(
    '[T06] while a request waits for its yes, %s: the short line, the waiting question again, and a yes answers that one',
    async (_title, ask) => {
      const call = await linkedCall();
      call.reply(ask.words, ask.step);
      await call.draftRead();
      await call.pass(0);
      await call.hearOut();
      await call.pass(400);
      call.heard();
      await call.speak(ask.words);
      const [line = '', question, ...more] = call.heard();
      expect(line).toContain(NO_ANSWER);
      expect(line).not.toMatch(/ask the cashier (?:about|a question)|\?/i);
      expect(question).toBe(questionOf('draft'));
      expect(more).toEqual([]);
      expect(call.sent()).toBe(0);
      await call.silence(20_000);
      expect(call.lines(), 'it is a request, which does not lapse so soon').not.toContain(LAPSED);
      await call.untilArmed();
      await call.press('1');
      expect(call.sent()).toBe(1);
      expect(call.fakes.requests.sent()).toMatchObject([
        { kind: 'setQuantity', proposedQuantity: 1 },
      ]);
      expect(call.lines().filter((said) => said.includes(askedBy('draft')))).not.toHaveLength(0);
    },
  );

  it('[T06] with another question beside it: both are answered, and nothing is offered', async () => {
    const call = await linkedCall();
    const words = 'What is my total and when does the tea expire?';
    call.reply(words, (context) =>
      answerWith({
        kind: 'questions',
        questions: [
          { ask: 'total', of: 'all', refs: [], number: 0 },
          ...questionsOf(ABOUT_TEA.step(context)),
        ],
      }),
    );
    call.heard();
    await call.speak(words);
    const heard = call.heard();
    expect(heard.join(' ')).toContain('one thousand one hundred forty rupees');
    expect(heard.join(' ')).toContain(NO_ANSWER);
    expect(heard.join(' ')).not.toMatch(/please say yes|ask the cashier (?:about|a question)/i);
    await expectNothingWaits(call);
    call.expectNoneSent();
  });

  it('[T06] with a request beside it: the short line, and only the request is read back and sent', async () => {
    const call = await linkedCall();
    const words = 'When does the tea expire, and I need a bag.';
    call.reply(words, (context) => {
      const bag = calls('bag')(context);
      if (bag.kind !== 'intent' || bag.intent.kind !== 'topicDraft') throw new Error('No topic.');
      return answerWith({
        kind: 'several',
        questions: [...questionsOf(ABOUT_TEA.step(context))],
        requests: [bag.intent],
      });
    });
    call.heard();
    await call.speak(words);
    const heard = call.heard();
    expect(heard.join(' ')).toContain(NO_ANSWER);
    expect(heard.join(' ').match(/Ask the cashier/g)).toHaveLength(1);
    expect(heard.at(-1)).toMatch(/Ask the cashier [^?]*\bbag\b[^?]*\?/);
    expect(heard.at(-1)?.endsWith(HOW_TO_SEND)).toBe(true);
    await freshly(call, 'yes');
    call.expectSentOnly(A_BAG);
  });

  it.each([
    [
      'the bill is closed',
      (call: MoreCall) => {
        call.fakes.register.setState('READY');
        call.fakes.register.setState('CLOSED');
      },
    ],
    [
      'the register sends nothing',
      (call: MoreCall) => {
        call.fakes.register.setAvailability('stale');
      },
    ],
  ])('[T06] when %s', async (_state, change) => {
    const call = await linkedCall();
    change(call);
    await call.silence(8_000);
    call.heard();
    await call.speak(ABOUT_TEA.words);
    for (const line of call.heard()) {
      expect(line).not.toMatch(/please say yes|ask the cashier (?:about|a question)/i);
    }
    await expectNothingWaits(call);
    call.expectNoneSent();
  });
});

describe('[T06] which item an offer is about', () => {
  // Only one item that is on the bill makes it an offer about that item. In every other case the
  // question is asked without one: never about a wrong item, and never with no offer at all.
  const refsOf = (
    context: Parameters<Ask['step']>[0],
    ...items: Parameters<typeof unanswerable>[0][]
  ) =>
    items.flatMap((item) => questionsOf(unanswerable(item)(context)).flatMap(({ refs }) => refs));

  it.each<readonly [string, readonly Parameters<typeof unanswerable>[0][]]>([
    ['an item that the words do not make clear', []],
    ['two items of the bill', ['tea', 'bread']],
    ['an item of the store that is not on the bill', ['filter coffee']],
  ])('[T06] %s: it is asked without an item, and a yes sends it without one', async (_t, items) => {
    const ask: Ask = {
      ...ABOUT_NONE,
      step: (context) =>
        answerWith({
          kind: 'questions',
          questions: [{ ask: 'noData', of: 'named', refs: refsOf(context, ...items), number: 0 }],
        }),
    };
    const call = await askingFor(ask, 'staffed', 'event');
    await call.freshYes();
    call.expectSentOnly();
  });

  // The words never put another item in the place of the one proposed (docs/FEATURES.md, F04), and
  // neither does what was spoken of before: the item of the offer is the one of the reply, or none.
  const PRICE_OF_TEA = 'How much is the tea?';

  it.each<{ title: string; teaBefore: boolean; ask: Ask }>([
    {
      title: 'the words name the bread, and the reply gives the rice',
      teaBefore: false,
      ask: { ...ABOUT_NONE, words: 'Is the bread fresh?', step: unanswerable('rice') },
    },
    {
      title: 'the tea was spoken of before, and the reply gives no item',
      teaBefore: true,
      ask: ABOUT_NONE,
    },
    {
      title: 'the tea was spoken of before, and the reply gives the tea',
      teaBefore: true,
      ask: { ...ABOUT_TEA, words: ABOUT_NONE.words },
    },
  ])(
    '[T06][F04] $title: "$ask.words" is offered as "$ask.question", and a yes sends just that',
    async ({ teaBefore, ask }) => {
      const call = new MoreCall(ask, 'staffed', 'event');
      await call.linked();
      if (teaBefore) {
        call.reply(PRICE_OF_TEA, (context) => {
          const [ref] = refsOf(context, 'tea');
          if (ref === undefined) throw new Error('The tea was not sent to the model.');
          return answerWith({ kind: 'query', field: 'linePrice', ref });
        });
        call.heard();
        await call.speak(PRICE_OF_TEA);
        expect(call.heard().join(' ')).toMatch(/\btea\b.*\bone hundred sixty rupees\b/i);
        await call.hearOut();
        await call.silence(3_000);
      }
      await call.reads();
      call.expectNoneSent('an offer sends nothing');
      await call.freshYes();
      call.expectSentOnly();
    },
  );
});

function questionsOf(step: ReturnType<Ask['step']>) {
  if (step.kind !== 'intent' || step.intent.kind !== 'questions') throw new Error('No question.');
  return step.intent.questions;
}

describe('[T06] an offer whose end the call cannot tell', () => {
  it.each(OFFERS.map((ask) => [ask.title, ask] as const))(
    '[T06] %s: in silence it lapses once, nothing is sent, and nothing waits after it',
    async (_title, ask) => {
      const call = await askingFor(ask, 'staffed', 'fail-closed');
      await call.silence(44_000);
      expect(call.lines().filter((text) => text === LAPSED)).toHaveLength(1);
      await expectNothingWaits(call);
      call.expectNoneSent();
    },
  );

  it.each(OFFERS.map((ask) => [ask.title, ask] as const))(
    '[T06] %s: it does not wait for longer than its message takes and 10 seconds',
    async (_title, ask) => {
      const call = await askingFor(ask, 'staffed', 'fail-closed');
      const at = call.now();
      await call.silence(40_000);
      const lapse = call.timedLines().filter(({ text }) => text === LAPSED);
      expect(lapse).toHaveLength(1);
      // Nobody speaks slower than 0.6 seconds for a word, with 2 seconds before the first.
      const mostMs = 2_000 + 600 * `${NO_ANSWER} ${call.question}`.split(' ').length;
      expect((lapse[0]?.at ?? Infinity) - at).toBeLessThanOrEqual(mostMs + LAPSE_MS);
    },
  );

  it.each(FRESH)('[T06] a %s to it sends nothing', async (way) => {
    const call = await askingFor(ABOUT_NONE, 'staffed', 'fail-closed');
    for (let time = 0; time < 3; time += 1) {
      await call.hearOut();
      await call.pass(2_000);
      if (way === '1') await call.press('1');
      else await call.speak('Yes.');
      call.expectNoneSent();
    }
    await call.silence(40_000);
    call.expectNoneSent();
    expect(call.gate()).toBe('none');
  });
});

describe('[T06] no order of words, keys and silence sends what was not read and then agreed to', () => {
  const COFFEE = { words: ASK_FOR_ONE, asks: askedBy('draft') };

  /** A small generator of numbers that are the same each time. */
  function numbers(seed: number): (below: number) => number {
    let state = seed;
    return (below) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % below;
    };
  }

  const ORDERS = Array.from({ length: 40 }, (_, index) => index + 1);
  /** How many requests were sent in the orders that have run, and how many orders that is. */
  let sentInAll = 0;
  let ordersRun = 0;

  // The checks below are made only when something was sent. So these orders show nothing unless some do.
  afterAll(() => {
    if (ordersRun < ORDERS.length) return;
    expect(sentInAll, 'requests sent over all the orders').toBeGreaterThan(0);
  });

  it.each(ORDERS)('[T06] order %i', async (seed) => {
    const next = numbers(seed * 7_919);
    const call = new MoreCall(ABOUT_TEA, seed % 2 === 0 ? 'staffed' : 'solo', 'event');
    await call.linked();
    for (const { words, step } of [ABOUT_TEA, ABOUT_NONE, A_BAG]) call.reply(words, step);
    for (const words of ['Okay.', 'Yes, but not yet.']) {
      call.reply(words, answerWith({ kind: 'unsupported' }));
    }
    const SAYS = [
      ABOUT_TEA.words,
      ABOUT_NONE.words,
      A_BAG.words,
      COFFEE.words,
      TOTAL_QUESTION,
      'Okay.',
      'Yes, but not yet.',
      'No.',
    ];
    /** What came of the last question that was read, as the caller heard it. */
    const QUESTION = /Ask the cashier [^?]*\?/;
    for (let step = 0; step < 14; step += 1) {
      const before = call.sent();
      const kind = next(6);
      const isYes = kind === 0 || kind === 1;
      if (kind === 0) {
        if (next(2) === 0) await call.speak('Yes.');
        else await call.answer('Yes.');
      } else if (kind === 1) await call.press('1');
      else if (kind === 2) await call.hearOut();
      else if (kind === 3) await call.silence(1_000 * (1 + next(12)));
      else await call.speak(SAYS[next(SAYS.length)] ?? 'Okay.');

      if (call.sent() === before) continue;
      expect(isYes, 'only a yes or a 1 sends').toBe(true);
      expect(call.sent()).toBe(before + 1);
      const all = call.lines();
      const asked = all.findLast((line) => QUESTION.test(line)) ?? '';
      const sent = call.fakes.requests.sent().at(-1);
      if (sent === undefined) throw new Error('Nothing was sent.');
      if (sent.kind !== 'topic') expect(asked).toContain(COFFEE.asks);
      else if (sent.topic === 'bag') expect(asked).toMatch(/\bbag\b/);
      else if ('lineId' in sent) expect(asked).toContain('Ask the cashier about the tea?');
      else expect(asked).toContain('Ask the cashier a question about an item?');
      await call.hearOut();
      call.fakes.requests.update(sent.requestId, { status: 'DECLINED', decision: 'declined' });
      await call.silence(3_000);
    }
    sentInAll += call.sent();
    ordersRun += 1;
  });
});
