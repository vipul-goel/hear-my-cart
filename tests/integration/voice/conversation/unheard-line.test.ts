import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { linesOf } from '../voice-call.js';
import {
  COFFEE,
  MAKE_COFFEE_ONE,
  aboutItem,
  armReadback,
  cashierApplies,
  coffeeReadback,
  dialIn,
  endConversationsAfterEach,
  expectCoffeeCard,
  latestReadback,
  press,
  replyWith,
  say,
  startSolo,
  timesOut,
  wait,
  type Conversation,
  type DialOptions,
  type ModelReply,
} from './conversation-call.js';

/*
 * An answer or a failure line that the caller's voice cut off before any of it was heard, in a whole
 * call (docs/FEATURES.md, F08; docs/TRD.md, sections 9 and 20). The mock caller plays the platform's
 * events in the order live calls have shown: lines cut off before they began to play get an
 * `interrupt` with no `agentSpeaking` before it. The tests of a watch alert are about a caller who
 * has turned the reading of the bill off, since an alert adds nothing while every change is read.
 */

endConversationsAfterEach();

const QUESTION = 'what is the total';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_WITH_ONE_COFFEE = 'Your current total is nine hundred rupees.';
/** At the first failure, and from the second in a row on, whatever the first was. */
const RECOVERY = "Sorry, I didn't catch that. Please say it again.";
const RECOVERY_WITH_KEYS =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
const USE_THE_KEYPAD =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';
const ONE_MOMENT = 'One moment.';
const UNCLEAR = 'hello are you there';

const TOTAL_QUERY: ModelReply = replyWith({ kind: 'query', field: 'total' });

const pass =
  ({ app }: Conversation) =>
  async (ms: number): Promise<void> => {
    await app.scheduler.advanceByAsync(ms);
  };

/** Everything said so far is played to its end. */
const hearOut = async (conversation: Conversation): Promise<void> => {
  await conversation.call.playOut({ pass: pass(conversation) });
};

/** The caller speaks over what was just sent, before any of it was heard. Gives what is said then. */
async function speakOver(conversation: Conversation, text: string, ms = 0): Promise<string[]> {
  const before = conversation.call.utterances().length;
  conversation.said.push(text);
  await conversation.call.cutByVoice(text, { pass: pass(conversation) });
  await wait(conversation, ms);
  return conversation.call.utterances().slice(before);
}

/** The caller speaks in silence. Gives what is said then. */
async function speak(conversation: Conversation, text: string): Promise<string[]> {
  const before = conversation.call.utterances().length;
  await say(conversation, text);
  return conversation.call.utterances().slice(before);
}

/** A solo call in which everything said so far was heard, with the whole bill. */
async function soloCall(options: DialOptions = {}): Promise<Conversation> {
  const conversation = await dialIn(options);
  await hearOut(conversation);
  await startSolo(conversation);
  await hearOut(conversation);
  conversation.model.answer(QUESTION, TOTAL_QUERY);
  return conversation;
}

/** A call in which the total was sent and none of it has been heard yet. */
async function totalSent(): Promise<Conversation> {
  const conversation = await soloCall();
  expect(await speak(conversation, QUESTION)).toEqual([TOTAL]);
  return conversation;
}

const CANNOT_HELP =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
/** The same while the bill cannot be checked: it offers nothing that the call cannot do then. */
const CANNOT_HELP_UNCHECKED = "I can't help with that. Say help to hear what you can ask.";
const CANNOT_HELP_WITH_KEY = "I can't help with that. Press 0 for help.";
const WHICH_ITEM = 'Which item do you mean?';

/**
 * Each way the caller's new words can be no new question, the line they get, and the line they get
 * when the words before them came to nothing either.
 */
const NOTHING_NEW: readonly {
  readonly what: string;
  readonly reply: ModelReply;
  readonly line: string;
  readonly second: string;
}[] = [
  {
    what: 'an unsupported request',
    reply: replyWith({ kind: 'unsupported' }),
    line: CANNOT_HELP,
    second: CANNOT_HELP_WITH_KEY,
  },
  {
    what: 'a question back about no item',
    reply: replyWith({ kind: 'clarify' }),
    line: WHICH_ITEM,
    second: WHICH_ITEM,
  },
  {
    what: 'a reply that cannot be used',
    reply: () => ({ kind: 'raw', value: { kind: 'nonsense' } }),
    line: RECOVERY,
    second: RECOVERY_WITH_KEYS,
  },
  {
    what: 'a failure',
    reply: () => ({ kind: 'failure', failure: 'unavailable' }),
    line: RECOVERY,
    second: RECOVERY_WITH_KEYS,
  },
];

describe('[F08] an answer cut off before any of it was heard', () => {
  it.each(NOTHING_NEW)(
    '[F08] $what after it: the answer is said again first, from the bill as it is now, and then the line for the new words, and nothing else',
    async ({ reply, line }) => {
      const conversation = await totalSent();
      conversation.model.answer(UNCLEAR, reply);
      conversation.fake.register.setQuantity('COF-I', 1);
      expect(await speakOver(conversation, UNCLEAR)).toEqual([TOTAL_WITH_ONE_COFFEE, line]);
      expect(linesOf(conversation.app.capture, 'a line that nobody heard is said again')).toEqual([
        expect.objectContaining({ event: 'unheardLineSaidAgain' }),
      ]);
    },
  );

  it.each(NOTHING_NEW)(
    '[F08] $what after a recovery prompt that nobody heard: each line is said once, and that of a second failure in a row names the keys',
    async ({ reply, second }) => {
      const conversation = await soloCall();
      conversation.model.answer(QUESTION, () => ({ kind: 'failure', failure: 'unavailable' }));
      conversation.model.answer(UNCLEAR, reply);
      expect(await speak(conversation, QUESTION)).toEqual([RECOVERY]);
      expect(await speakOver(conversation, UNCLEAR)).toEqual(
        second === RECOVERY_WITH_KEYS ? [second] : [RECOVERY, second],
      );
    },
  );

  it.each(NOTHING_NEW)(
    '[F08] $what after a refusal that nobody heard: each line is said once, and that of a second failure in a row names the keys',
    async ({ reply, second }) => {
      const conversation = await soloCall();
      conversation.model.answer('sing me a song', replyWith({ kind: 'unsupported' }));
      conversation.model.answer(UNCLEAR, reply);
      expect(await speak(conversation, 'sing me a song')).toEqual([CANNOT_HELP]);
      expect(await speakOver(conversation, UNCLEAR)).toEqual(
        second === CANNOT_HELP_WITH_KEY ? [second] : [CANNOT_HELP, second],
      );
    },
  );

  it('[T12] when the new words time out, the recovery prompt still follows the answer', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, timesOut(conversation.timing));
    expect(await speakOver(conversation, UNCLEAR, conversation.timing.modelTimeoutMs)).toEqual([
      ONE_MOMENT,
      TOTAL,
      RECOVERY,
    ]);
  });

  it('[T12] the first live call: a question times out, the caller speaks into the silence, and hears the failure line after "One moment."', async () => {
    const conversation = await soloCall();
    conversation.model.answer(QUESTION, timesOut(conversation.timing));
    conversation.model.answer(UNCLEAR, timesOut(conversation.timing));
    await say(conversation, QUESTION);
    await wait(conversation, 1_500);
    expect(conversation.call.utterances().at(-1)).toBe(ONE_MOMENT);
    // Two words are over well before the question is given up: the platform reports them at once.
    await conversation.call.playOut();
    await wait(conversation, conversation.timing.modelTimeoutMs);
    expect(conversation.call.utterances().at(-1)).toBe(RECOVERY);
    expect(await speakOver(conversation, UNCLEAR, conversation.timing.modelTimeoutMs)).toEqual([
      ONE_MOMENT,
      RECOVERY_WITH_KEYS,
    ]);
  });

  it('[F08] "One moment." heard before the caller’s words are worked out does not count as the lost line having been heard', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }, { delayMs: 2_900 }));
    expect(await speakOver(conversation, UNCLEAR, 1_500)).toEqual([ONE_MOMENT]);
    const before = conversation.call.utterances().length;
    await conversation.call.playOut();
    await wait(conversation, 2_900);
    expect(conversation.call.utterances().slice(before)).toEqual([TOTAL, CANNOT_HELP]);
  });

  it('[F08] it is said again once: cut off unheard again, the next words get their own line', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    expect(await speakOver(conversation, UNCLEAR)).toEqual([TOTAL, RECOVERY]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([RECOVERY_WITH_KEYS]);
  });

  it('[F03] 7 after it was said again says the line that followed it, as after any two lines', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }));
    expect(await speakOver(conversation, UNCLEAR)).toEqual([TOTAL, CANNOT_HELP]);
    await hearOut(conversation);
    const before = conversation.call.utterances().length;
    await press(conversation, '7');
    expect(conversation.call.utterances().slice(before)).toEqual([CANNOT_HELP]);
  });

  it('[F04] the question back that follows the answer is asked and counted: the next unclear words get the keypad', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'clarify' }));
    expect(await speakOver(conversation, UNCLEAR)).toEqual([TOTAL, WHICH_ITEM]);
    await hearOut(conversation);
    expect(await speak(conversation, UNCLEAR)).toEqual([USE_THE_KEYPAD]);
  });

  it('[F04] "it" after the answer was said again stands for what it stood for before', async () => {
    const conversation = await soloCall();
    const price = 'how much is the rice';
    conversation.model.answer(
      price,
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }));
    const [answer] = await speak(conversation, price);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([answer, CANNOT_HELP]);
    await hearOut(conversation);
    conversation.model.answer(
      'how many of it',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    const said = await speak(conversation, 'how many of it');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/one packet.*rice|rice.*one/iu);
  });

  it('[F04] a failure line lost between two questions back leaves the count as it was: the second one gets the keypad offer', async () => {
    const conversation = await soloCall();
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'clarify' }));
    conversation.model.answer('uh', () => ({ kind: 'failure', failure: 'unavailable' }));
    expect(await speak(conversation, UNCLEAR)).toEqual(['Which item do you mean?']);
    await hearOut(conversation);
    expect(await speak(conversation, 'uh')).toEqual([RECOVERY]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([USE_THE_KEYPAD]);
  });
});

/**
 * The caller speaks over what was just sent, before any of it was heard, and `meanwhile` happens as
 * the platform has reported the interruption. Gives everything said from then on.
 */
async function speakOverWhile(
  conversation: Conversation,
  text: string,
  meanwhile: () => void,
  ms = 0,
): Promise<string[]> {
  const before = conversation.call.utterances().length;
  conversation.call.interrupt('');
  await wait(conversation, 100);
  meanwhile();
  await wait(conversation, 700);
  await say(conversation, text);
  await wait(conversation, ms);
  return conversation.call.utterances().slice(before);
}

const REQUEST_OPEN = 'A request is already open. You can ask for its status.';
/** The outcome of the coffee request, and the line of the solo demo that follows it. */
const OUTCOME = `Your bill now shows one packet. ${TOTAL_WITH_ONE_COFFEE}`;
const WHAT_NEXT = "Ask about another item, or say, I'm finished.";
const STATUS = 'what about my request';
const NO_REQUEST = 'You have not sent a request on this call.';

/** A call whose request to make the coffee one is on the cashier's screen, with all of it heard. */
async function requestOpen(): Promise<{
  readonly conversation: Conversation;
  readonly request: Request;
}> {
  const conversation = await soloCall();
  conversation.model.answer(
    MAKE_COFFEE_ONE,
    aboutItem('coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
  );
  await say(conversation, MAKE_COFFEE_ONE);
  await armReadback(conversation, COFFEE);
  await press(conversation, '1');
  const request = expectCoffeeCard(conversation);
  await wait(conversation, 5_000);
  await hearOut(conversation);
  conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }));
  return { conversation, request };
}

describe('[F08] a lost line that is out of date or told already is not said again', () => {
  it('[F06] "A request is already open" is dropped when the outcome of that request has been said', async () => {
    const { conversation, request } = await requestOpen();
    conversation.model.answer(
      'remove the bread',
      aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref })),
    );
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }, { delayMs: 1_000 }));
    expect(await speak(conversation, 'remove the bread')).toEqual([REQUEST_OPEN]);
    const applied = (): void => {
      cashierApplies(conversation, request, 'COF-I', 1);
    };
    const said = await speakOverWhile(conversation, UNCLEAR, applied, 900);
    expect(said).toEqual([OUTCOME, WHAT_NEXT]);
    const before = conversation.call.utterances().length;
    await wait(conversation, 10_000);
    expect(conversation.call.utterances().slice(before)).toEqual([CANNOT_HELP]);
  });

  it('[F06] it is dropped as well when the outcome is only queued ahead of it as the words are worked out', async () => {
    const { conversation, request } = await requestOpen();
    conversation.model.answer(
      'remove the bread',
      aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref })),
    );
    expect(await speak(conversation, 'remove the bread')).toEqual([REQUEST_OPEN]);
    // The outcome waits for its coalescing window, which is not over as the words are answered.
    const said = await speakOverWhile(conversation, UNCLEAR, () => {
      cashierApplies(conversation, request, 'COF-I', 1);
    });
    expect(said).toEqual([]);
    const before = conversation.call.utterances().length;
    await wait(conversation, 10_000);
    expect(conversation.call.utterances().slice(before)).toEqual([OUTCOME, WHAT_NEXT, CANNOT_HELP]);
  });

  it('[F06] a lost total is dropped when an outcome has given the new total', async () => {
    const { conversation, request } = await requestOpen();
    expect(await speak(conversation, QUESTION)).toEqual([TOTAL]);
    const applied = (): void => {
      cashierApplies(conversation, request, 'COF-I', 1);
    };
    const said = await speakOverWhile(conversation, UNCLEAR, applied, 10_000);
    expect(said).toEqual([OUTCOME, WHAT_NEXT, CANNOT_HELP]);
  });

  it('[F06] an outcome cut off beside a lost status is told once', async () => {
    const { conversation, request } = await requestOpen();
    conversation.model.answer(
      'what about my request',
      replyWith({ kind: 'query', field: 'status' }),
    );
    const before = conversation.call.utterances().length;
    cashierApplies(conversation, request, 'COF-I', 1);
    await wait(conversation, conversation.timing.coalesceMs);
    expect(conversation.call.utterances().slice(before)).toEqual([OUTCOME, WHAT_NEXT]);
    // The caller asks for the status at once: both lines are lost to the next words.
    expect(await speak(conversation, 'what about my request')).toEqual([OUTCOME]);
    expect(await speakOver(conversation, UNCLEAR, 10_000)).toEqual([OUTCOME, CANNOT_HELP]);
  });

  it('[F06] an outcome that the queue says again takes the place of the lost status that 6 gave, and the log claims no line said again', async () => {
    const { conversation, request } = await requestOpen();
    cashierApplies(conversation, request, 'COF-I', 1);
    await wait(conversation, conversation.timing.coalesceMs);
    const before = conversation.call.utterances().length;
    await press(conversation, '6');
    expect(conversation.call.utterances().slice(before)).toEqual([OUTCOME]);
    expect(await speakOver(conversation, UNCLEAR, 10_000)).toEqual([
      OUTCOME,
      WHAT_NEXT,
      CANNOT_HELP,
    ]);
    expect(linesOf(conversation.app.capture, 'a line that nobody heard is said again')).toEqual([]);
  });

  it('[F06] a lost status with no request on the call is said again once', async () => {
    const conversation = await soloCall();
    conversation.model.answer(STATUS, replyWith({ kind: 'query', field: 'status' }));
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }));
    expect(await speak(conversation, STATUS)).toEqual([NO_REQUEST]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([NO_REQUEST, CANNOT_HELP]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([CANNOT_HELP_WITH_KEY]);
    expect(
      linesOf(conversation.app.capture, 'a line that nobody heard is said again'),
    ).toHaveLength(1);
  });

  it('[F06] a lost status of a settled request is said again once, however often it is lost again', async () => {
    const { conversation, request } = await requestOpen();
    conversation.model.answer(STATUS, replyWith({ kind: 'query', field: 'status' }));
    cashierApplies(conversation, request, 'COF-I', 1);
    await wait(conversation, 5_000);
    await hearOut(conversation);
    expect(await speak(conversation, STATUS)).toEqual([OUTCOME]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([OUTCOME, CANNOT_HELP]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([CANNOT_HELP_WITH_KEY]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([CANNOT_HELP_WITH_KEY]);
    expect(
      linesOf(conversation.app.capture, 'a line that nobody heard is said again'),
    ).toHaveLength(1);
  });

  const LOST_WATCH_LINES = [
    { what: 'that it is followed now', asked: 1, line: /^I am now following instant coffee/u },
    { what: 'that it was followed already', asked: 2, line: /^I am already following/u },
  ];

  /**
   * The caller asks so often to follow the coffee, and hears every line but the last. Gives that one.
   * The words said over it are worked out for longer than an announcement waits.
   */
  const watchTheCoffee = async (conversation: Conversation, asked: number): Promise<string[]> => {
    const watch = 'watch the coffee';
    conversation.model.answer(
      watch,
      aboutItem('coffee', (ref) => ({ kind: 'watch', ref })),
    );
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }, { delayMs: 2_900 }));
    let last: string[] = [];
    for (let time = 0; time < asked; time += 1) {
      if (time > 0) await hearOut(conversation);
      last = await speak(conversation, watch);
    }
    return last;
  };

  it.each(LOST_WATCH_LINES)(
    '[F07] a lost line about a watch ($what) is dropped by the alert that told the end of the watch',
    async ({ asked, line }) => {
      const conversation = await soloCall({ readsNothing: true });
      expect(await watchTheCoffee(conversation, asked)).toEqual([expect.stringMatching(line)]);
      const said = await speakOverWhile(
        conversation,
        UNCLEAR,
        () => {
          conversation.fake.register.setQuantity('COF-I', 0);
        },
        10_000,
      );
      expect(said).toHaveLength(3);
      expect(said.filter((each) => /removed|no longer/iu.test(each))).toHaveLength(1);
      expect(said).toContain(ONE_MOMENT);
      expect(said.at(-1)).toBe(CANNOT_HELP);
    },
  );

  it.each(LOST_WATCH_LINES)(
    '[F07][F03] while every change is read, a lost line about a watch ($what) is not said again once the item was taken off: the call reads that',
    async ({ asked, line }) => {
      const conversation = await soloCall();
      expect(await watchTheCoffee(conversation, asked)).toEqual([expect.stringMatching(line)]);
      const readBefore = conversation.read().length;
      const said = await speakOverWhile(
        conversation,
        UNCLEAR,
        () => {
          conversation.fake.register.setQuantity('COF-I', 0);
        },
        10_000,
      );
      expect(said).toEqual([ONE_MOMENT, CANNOT_HELP]);
      await hearOut(conversation);
      await wait(conversation, 10_000);
      expect(conversation.call.utterances().at(-1)).toBe(CANNOT_HELP);
      expect(conversation.read().slice(readBefore)).toEqual([
        'Instant coffee was taken off your bill.',
        'Your current total is six hundred sixty rupees.',
      ]);
    },
  );

  it('[F07][F03] while every change is read, a lost line about a watch is said again as long as the item is followed', async () => {
    const conversation = await soloCall();
    const [lost] = await watchTheCoffee(conversation, 1);
    const readBefore = conversation.read().length;
    const said = await speakOverWhile(
      conversation,
      UNCLEAR,
      () => {
        conversation.fake.register.setQuantity('COF-I', 3);
      },
      10_000,
    );
    expect(said).toEqual([ONE_MOMENT, lost, CANNOT_HELP]);
    await hearOut(conversation);
    await wait(conversation, 10_000);
    expect(conversation.read().slice(readBefore)).toEqual([
      'Instant coffee again. Three packets now, seven hundred twenty rupees.',
    ]);
  });

  it('[F07] a lost line about a watch is said again when no alert came since', async () => {
    const conversation = await soloCall();
    conversation.model.answer(
      'watch the coffee',
      aboutItem('coffee', (ref) => ({ kind: 'watch', ref })),
    );
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }));
    const [lost] = await speak(conversation, 'watch the coffee');
    expect(await speakOver(conversation, UNCLEAR)).toEqual([lost, CANNOT_HELP]);
  });

  it('[F07] a lost quantity is dropped when a watch alert has given that quantity', async () => {
    const conversation = await soloCall({ readsNothing: true });
    conversation.model.answer(
      'watch the coffee',
      aboutItem('coffee', (ref) => ({ kind: 'watch', ref })),
    );
    conversation.model.answer(
      'how many coffees',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }, { delayMs: 2_900 }));
    await speak(conversation, 'watch the coffee');
    await hearOut(conversation);
    const [lost] = await speak(conversation, 'how many coffees');
    expect(lost).toMatch(/two packets/iu);
    const said = await speakOverWhile(
      conversation,
      UNCLEAR,
      () => {
        conversation.fake.register.setQuantity('COF-I', 3);
      },
      10_000,
    );
    expect(said.filter((line) => /three packets/iu.test(line))).toHaveLength(1);
    expect(said.at(-1)).toBe(CANNOT_HELP);
    expect(said).toHaveLength(3);
  });

  it('[F07] a lost count is said again after a watch alert that gave one of its quantities, since the alert does not tell the count', async () => {
    const conversation = await soloCall({ readsNothing: true });
    conversation.model.answer(
      'watch the coffee',
      aboutItem('coffee', (ref) => ({ kind: 'watch', ref })),
    );
    conversation.model.answer(
      'how many things do I have',
      replyWith({
        kind: 'questions',
        questions: [{ ask: 'unitCount', of: 'all', refs: [], number: 0 }],
      }),
    );
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }, { delayMs: 2_900 }));
    await speak(conversation, 'watch the coffee');
    await hearOut(conversation);
    expect(await speak(conversation, 'how many things do I have')).toEqual([
      'Four different items are on your bill, five units in all.',
    ]);
    const said = await speakOverWhile(
      conversation,
      UNCLEAR,
      () => {
        conversation.fake.register.setQuantity('COF-I', 3);
      },
      10_000,
    );
    expect(said.filter((line) => /three packets/iu.test(line))).toHaveLength(1);
    expect(said.slice(-2)).toEqual([
      'Four different items are on your bill, six units in all.',
      CANNOT_HELP,
    ]);
    expect(said).toHaveLength(4);
  });

  it('[F07] a watch alert about something else drops nothing', async () => {
    const conversation = await soloCall({ readsNothing: true });
    conversation.model.answer(
      'watch the coffee',
      aboutItem('coffee', (ref) => ({ kind: 'watch', ref })),
    );
    conversation.model.answer(
      'how much is the rice',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }, { delayMs: 2_900 }));
    await speak(conversation, 'watch the coffee');
    await hearOut(conversation);
    const [lost] = await speak(conversation, 'how much is the rice');
    const said = await speakOverWhile(
      conversation,
      UNCLEAR,
      () => {
        conversation.fake.register.setQuantity('COF-I', 3);
      },
      10_000,
    );
    expect(said.filter((line) => /three packets/iu.test(line))).toHaveLength(1);
    expect(said.slice(-2)).toEqual([lost, CANNOT_HELP]);
    expect(said).toHaveLength(4);
  });

  it('[T13] a lost total is dropped when the call has corrected it, and only the line for the words follows', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, timesOut(conversation.timing));
    const said = await speakOverWhile(
      conversation,
      UNCLEAR,
      () => {
        conversation.fake.register.setQuantity('COF-I', 1);
      },
      10_000,
    );
    expect(said.filter((line) => line.includes(TOTAL_WITH_ONE_COFFEE))).toHaveLength(1);
    expect(said).toHaveLength(3);
    expect(said).toContain(ONE_MOMENT);
    expect(said.at(-1)).toBe(RECOVERY);
  });

  it('[T13] a lost refusal, which states nothing, is dropped by the correction of a value said before it', async () => {
    const conversation = await totalSent();
    // Heard almost to its end as the bill changes, so the total is one the call corrects.
    await conversation.call.startPlaying({ pass: pass(conversation) });
    conversation.model.answer('sing me a song', replyWith({ kind: 'unsupported' }));
    conversation.model.answer(UNCLEAR, timesOut(conversation.timing));
    await conversation.call.playOut();
    expect(await speak(conversation, 'sing me a song')).toEqual([CANNOT_HELP]);
    const said = await speakOverWhile(
      conversation,
      UNCLEAR,
      () => {
        conversation.fake.register.setQuantity('COF-I', 1);
      },
      10_000,
    );
    expect(said.filter((line) => line.includes(TOTAL_WITH_ONE_COFFEE))).toHaveLength(1);
    expect(said).not.toContain(CANNOT_HELP);
    expect(said).toHaveLength(3);
    // The second failure in a row, though of another kind.
    expect(said.at(-1)).toBe(RECOVERY_WITH_KEYS);
  });

  it('[F09] a lost answer is dropped when a safety line has been said since', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, replyWith({ kind: 'unsupported' }));
    const said = await speakOverWhile(conversation, UNCLEAR, () => {
      conversation.fake.register.setAvailability('stale');
    });
    expect(said).not.toContain(TOTAL);
    expect(said.at(-1)).toBe(CANNOT_HELP_UNCHECKED);
  });
});

describe('[F08] every other case is as before', () => {
  it('[F08] a new question is answered, and the lost answer is dropped for good', async () => {
    const conversation = await totalSent();
    conversation.model.answer(
      'how much is the rice',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    const said = await speakOver(conversation, 'how much is the rice');
    expect(said).toHaveLength(1);
    expect(said).not.toContain(TOTAL);
    await hearOut(conversation);
    expect(await speak(conversation, UNCLEAR)).toEqual([RECOVERY]);
  });

  it('[F08] a question back that offers items belongs to a new question and is asked', async () => {
    const conversation = await soloCall();
    // Two items named together: "it" is unclear afterwards, and the call asks which of the two.
    conversation.model.answer('the rice and the bread', replyWith({ kind: 'clarify' }));
    await speak(conversation, 'the rice and the bread');
    await hearOut(conversation);
    expect(await speak(conversation, QUESTION)).toEqual([TOTAL]);
    conversation.model.answer('how much is it', replyWith({ kind: 'clarify' }));
    const said = await speakOver(conversation, 'how much is it');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/rice.*bread/iu);
  });

  it('[F08] an answer that had begun to play is not said again', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    await conversation.call.startPlaying({ pass: pass(conversation) });
    expect(await speakOver(conversation, UNCLEAR)).toEqual([RECOVERY]);
  });

  it('[F08] an answer that was heard to its end is not said again', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    await hearOut(conversation);
    expect(await speak(conversation, UNCLEAR)).toEqual([RECOVERY]);
  });

  it('[F08] with no interrupt, the words the caller spoke meanwhile bring nothing back', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    expect(await speak(conversation, UNCLEAR)).toEqual([RECOVERY]);
  });

  it('[F08] a call on which the platform has reported no speech yet leaves doubt: nothing is said again', async () => {
    const conversation = await dialIn();
    await startSolo(conversation);
    conversation.model.answer(QUESTION, TOTAL_QUERY);
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    expect(await speak(conversation, QUESTION)).toEqual([TOTAL]);
    expect(await speakOver(conversation, UNCLEAR)).toEqual([RECOVERY]);
  });

  it('[F08] a key between the interruption and the words clears it', async () => {
    const conversation = await totalSent();
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    conversation.call.interrupt('');
    await wait(conversation, 100);
    await press(conversation, '1');
    expect(await speak(conversation, UNCLEAR)).toEqual([RECOVERY]);
  });

  it('[T06] while a confirmation is pending the readback follows the answer and the line alike, and a lost answer is not said again', async () => {
    const conversation = await coffeeReadback();
    await hearOut(conversation);
    conversation.model.answer(QUESTION, TOTAL_QUERY);
    conversation.model.answer(UNCLEAR, () => ({ kind: 'failure', failure: 'unavailable' }));
    const readback = latestReadback(conversation, COFFEE).text;
    expect(await speak(conversation, QUESTION)).toEqual([TOTAL, readback]);
    const said = await speakOver(conversation, UNCLEAR, conversation.timing.alertQuietMs);
    expect(said).toEqual(["Sorry, I didn't catch that.", readback]);
  });
});
