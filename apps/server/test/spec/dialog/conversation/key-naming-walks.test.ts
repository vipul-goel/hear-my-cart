import { describe, expect, it } from 'vitest';

import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import {
  ASK_FOR_ONE,
  QuestionCall,
  TOTAL_QUESTION,
  answerWith,
  type Mode,
  type Tracker,
} from '../draft/spoken-consent-support.js';
import { firstFew, seeded, type Choices } from '../spoken/spoken-support.js';
import { wrongKeyNaming, type Before, type CallEvent } from './key-naming.js';

/*
 * When a line names a key, over many calls (docs/FEATURES.md, sections 6.5, 6.7 and 6.8;
 * docs/TEST_PLAN.md, T12). Each walk is one call from its link on: questions, requests, answers and
 * things nobody can answer, every key, silence, changes on the register, alerts, a cashier who
 * declines, a bill that cannot be checked for a while, a question that is cut off, and a model that
 * fails in each of its ways, in an order that a fixed seed gives. `key-naming.ts` then reads the record
 * of the call.
 */

/** Longer than the model may take, in steps. */
const MOST_SECONDS = 12;

/** What the call says of a key that did nothing: about the key, or why the question was not read. */
const AFTER_A_KEY = /^That key |^I cannot check the bill right now, so I cannot read /;

/** One call, with its record. */
class RecordedCall {
  readonly call: QuestionCall;
  readonly record: CallEvent[] = [];
  readonly told: string[] = [];
  #taken = 0;

  constructor(mode: Mode, tracker: Tracker, readsNothing: boolean) {
    this.call = new QuestionCall({ kind: 'draft', mode, tracker, readsNothing });
  }

  async linked(): Promise<void> {
    await this.call.linked();
    // The welcome and the key that chose its answer come before the link: only what follows counts.
    const from = this.call
      .lines()
      .findIndex((line) => /^Connected\.|^This is a solo demo\b/.test(line));
    expect(from, 'the call is linked').toBeGreaterThanOrEqual(0);
    this.#taken = from;
    this.#take('nothing');
  }

  #take(before: Before): void {
    const lines = this.call.timedLines().slice(this.#taken);
    this.#taken += lines.length;
    for (const { text, at } of lines) {
      // Why a key did nothing is said a moment after it, when the caller may already speak.
      const key = this.record.findLast((event) => event.kind === 'key');
      const justPressed = key !== undefined && at - key.at <= 1_000;
      const answers = justPressed && AFTER_A_KEY.test(text) ? 'key' : before;
      this.record.push({ at, kind: 'line', text, before: answers });
    }
  }

  /** What was said up to now, and everything still to be heard, answers this. */
  async #heard(before: Before): Promise<void> {
    this.#take(before);
    for (let turn = 0; turn < 10 && this.call.player.unheard().length > 0; turn += 1) {
      await this.call.hearOut();
      this.#take(before);
    }
  }

  /** The caller speaks. A call that never knows an end takes the words for words over its reading. */
  #hears(words: string): void {
    const reading = this.call.session.gate.pending();
    const over =
      this.call.knowsNoEnd && reading?.state === 'reading' && reading.utteranceId !== null;
    this.record.push({ at: this.call.now(), kind: 'speech', words, over });
  }

  async says(words: string): Promise<void> {
    this.told.push(`says "${words}"`);
    this.#hears(words);
    const had = this.#taken;
    await this.call.answer(words);
    await this.call.pass(0);
    this.#take('speech');
    for (let second = 0; second < MOST_SECONDS; second += 1) {
      const said = this.call.lines().slice(had);
      if (said.some((line) => line !== 'One moment.')) break;
      await this.call.pass(1_000);
      this.#take('speech');
    }
    await this.#heard('speech');
  }

  async presses(key: string): Promise<void> {
    this.told.push(`presses ${key}`);
    this.record.push({ at: this.call.now(), kind: 'key', key });
    await this.call.press(key);
    await this.call.pass(0);
    await this.#heard('key');
  }

  /** Something that is not the caller's happens, and what comes of it is heard. */
  async happens(title: string, act: () => void, bill?: boolean): Promise<void> {
    this.told.push(title);
    if (bill !== undefined) {
      this.record.push({ at: this.call.now(), kind: 'bill', readable: bill });
    }
    act();
    await this.waits(2_000);
  }

  async waits(ms: number): Promise<void> {
    this.told.push(`${String(ms)} ms`);
    const until = this.call.now() + ms;
    while (this.call.now() < until) {
      await this.call.pass(Math.min(250, until - this.call.now()));
      await this.#heard('nothing');
    }
  }

  /** The question is asked again, and a sound cuts it off, up to three times, with no words after it. */
  async cutsOff(): Promise<void> {
    if (this.call.gate() === 'none') return;
    this.told.push('has the question repeated and cuts it off');
    this.#hears('Repeat.');
    await this.call.answer('Repeat.');
    await this.call.pass(0);
    this.#take('speech');
    for (let time = 0; time < 3; time += 1) {
      if (this.call.gate() === 'none' || this.call.player.unheard().length === 0) break;
      await this.call.player.startPlaying({ pass: this.call.pass });
      this.record.push({ at: this.call.now(), kind: 'cut' });
      await this.call.player.cutBySound({ pass: this.call.pass });
      for (let quarter = 0; quarter < 24; quarter += 1) {
        await this.call.pass(250);
        this.#take('speech');
        if (this.call.player.unheard().length > 0) break;
      }
    }
    await this.#heard('speech');
  }
}

const about =
  (item: RegExp, step: (ref: IntentContext['candidates'][number]['ref']) => FakeIntentStep) =>
  ({ candidates }: IntentContext): FakeIntentStep => {
    const found = candidates.find(({ label }) => item.test(label));
    return found === undefined ? answerWith({ kind: 'clarify' }) : step(found.ref);
  };

type Reply = FakeIntentStep | ((context: IntentContext) => FakeIntentStep);

/** What the model makes of the sentences that are on no list of the call's own. */
const REPLIES: readonly (readonly [words: string, reply: Reply])[] = [
  [
    'How much is the rice?',
    about(/\brice\b/i, (ref) => answerWith({ kind: 'query', field: 'unitPrice', ref })),
  ],
  ['Remove the tea.', about(/\btea\b/i, (ref) => answerWith({ kind: 'removeDraft', ref }))],
  ['Follow the rice.', about(/\brice\b/i, (ref) => answerWith({ kind: 'watch', ref }))],
  ['Follow the tea.', about(/\btea\b/i, (ref) => answerWith({ kind: 'watch', ref }))],
  [
    'Tell me about repeats and discounts.',
    answerWith({ kind: 'alerts', repeats: true, discounts: true }),
  ],
  ['What about that one?', answerWith({ kind: 'clarify' })],
  ['How is that thing I asked for?', answerWith({ kind: 'query', field: 'status' })],
  ['I am a bit lost here.', answerWith({ kind: 'help' })],
  ['Sing me a song.', answerWith({ kind: 'unsupported' })],
  ['It takes too long.', answerWith({ kind: 'query', field: 'total' }, 60_000)],
  ['It answers nonsense.', { kind: 'raw', value: { kind: 'query', field: 'everything' } }],
  ['It is out of reach.', { kind: 'failure', failure: 'unavailable' }],
  ['It will not say.', { kind: 'failure', failure: 'refused' }],
];

/** Everything that is said to the call. The answers and the requests come up more often. */
const SAID: readonly string[] = [
  ...REPLIES.map(([words]) => words),
  TOTAL_QUESTION,
  ASK_FOR_ONE,
  ASK_FOR_ONE,
  ASK_FOR_ONE,
  'Remove the tea.',
  'Yes.',
  'Yes.',
  'No.',
  'Okay.',
  'Repeat.',
  'Help.',
  'Which keys?',
  "What's the status?",
  'Stop listening.',
  "I'm finished.",
];
const KEYS = ['0', '1', '1', '1', '2', '2', '3', '4', '5', '6', '6', '7', '8', '9', '#', '*'];

type Move = (on: RecordedCall, choices: Choices) => Promise<void>;

const cashierDeclines: Move = async (on) => {
  const open = on.call.fakes.requests.sent().at(-1);
  if (open?.status === 'QUEUED') {
    await on.happens('the card is on the screen', () => {
      on.call.fakes.requests.update(open.requestId, { status: 'DELIVERED' });
    });
  } else if (open?.status === 'DELIVERED') {
    await on.happens('the cashier declines', () => {
      on.call.fakes.requests.update(open.requestId, { status: 'DECLINED', decision: 'declined' });
    });
  }
};

/** A request is asked for, heard whole and confirmed, by voice or with 1. */
const sendsRequest: Move = async (on, choices) => {
  await on.says(choices.pick([ASK_FOR_ONE, 'Remove the tea.']));
  await on.waits(1_000);
  if (on.call.gate() !== 'armed') return;
  await (choices.below(2) === 0 ? on.says('Yes.') : on.presses('1'));
  await cashierDeclines(on, choices);
};
/** The caller asks for alerts, and the register then shows a change that one is due for. */
const getsAnAlert: Move = async (on, choices) => {
  const { register } = on.call.fakes;
  if (choices.below(2) === 0) {
    await on.says('Follow the tea.');
    const boxes = register.line('TEA')?.quantity;
    if (boxes === undefined) return;
    await on.happens('the cashier changes the tea that is followed', () => {
      register.setQuantity('TEA', boxes === 2 ? 3 : 2);
    });
  } else {
    await on.says('Tell me about repeats and discounts.');
    await on.happens('the rice is discounted', () => {
      register.setDiscount('RIC', (1 + choices.below(5)) * 1_000);
    });
  }
  // An alert waits until the caller has been quiet for a moment.
  await on.waits(3_000);
};
/** The bill cannot be checked for a while, half of the time with a request that has just been read. */
const registerStops: Move = async (on, choices) => {
  const { register } = on.call.fakes;
  if (choices.below(2) === 0) await on.says(ASK_FOR_ONE);
  await on.happens('the register stops', () => register.setAvailability('stale'), false);
  for (let more = choices.below(3); more >= 0; more -= 1) {
    await (choices.below(2) === 0 ? on.says(ASK_FOR_ONE) : on.presses('7'));
  }
  await on.happens('the register is back', () => register.setAvailability(null), true);
};
const asksForStatus: Move = (on, choices) =>
  choices.below(2) === 0 ? on.says("What's the status?") : on.presses('6');

const MOVES: readonly Move[] = [
  sendsRequest,
  sendsRequest,
  sendsRequest,
  asksForStatus,
  asksForStatus,
  getsAnAlert,
  getsAnAlert,
  ...Array.from({ length: 9 }, (): Move => (on, choices) => on.says(choices.pick(SAID))),
  ...Array.from({ length: 5 }, (): Move => (on, choices) => on.presses(choices.pick(KEYS))),
  (on, choices) => on.waits(1_000 + choices.below(20_000)),
  (on, choices) =>
    on.happens('the cashier changes the tea', () => {
      on.call.fakes.register.setQuantity('TEA', 1 + choices.below(3));
    }),
  cashierDeclines,
  cashierDeclines,
  registerStops,
  registerStops,
  (on) => on.cutsOff(),
];

const STEPS = 40;
const SEEDS = Array.from({ length: 12 }, (_, index) => index + 1);

/**
 * In half of the calls every item and every change is read as it comes, as with nothing set. In the
 * other half the shopper has nothing read after the opening, and hears the alerts that they turn on.
 */
const readsNothingIn = (seed: number): boolean => seed % 2 === 0;

/** One whole call. It ends early when the caller finishes a demo. */
async function walk(mode: Mode, tracker: Tracker, seed: number): Promise<RecordedCall> {
  const choices = seeded(seed * 7_919);
  const on = new RecordedCall(mode, tracker, readsNothingIn(seed));
  for (const [words, reply] of REPLIES) on.call.reply(words, reply);
  await on.linked();
  for (let step = 0; step < STEPS; step += 1) await choices.pick(MOVES)(on, choices);
  return on;
}

/** Every kind of breach once, with the events of the call that led to it, and what was done in all. */
function expectNoBreach({ record, told }: RecordedCall): void {
  const breaches = wrongKeyNaming(record);
  const kinds = [...new Set(breaches.map(({ text, why }) => `${why}: ${text}`))];
  const [first] = breaches;
  const until = record.findIndex((event) => event.kind === 'line' && event.at === first?.at);
  const leading = record.slice(Math.max(0, until - 20), until + 3).map((event) => {
    const { at, kind, ...rest } = event;
    return `${String(at)} ${kind} ${Object.values(rest).join(' | ')}`;
  });
  expect(firstFew(kinds), [told.join(', '), ...(first ? leading : [])].join('\n')).toEqual([]);
}

/** What a caller says or presses once the call reads the question no more by itself. */
const AFTER_GIVING_UP: readonly Move[] = [
  (on) => on.says('Sing me a song.'),
  (on) => on.says('It is out of reach.'),
  (on) => on.says('It is out of reach.'),
  (on) => on.says('Okay.'),
  (on) => on.says('What about that one?'),
  (on) => on.says('What about that one?'),
  (on) => on.says(TOTAL_QUESTION),
  (on) => on.says('Help.'),
  (on) => on.says('Yes.'),
  (on) => on.presses('1'),
  (on) => on.presses('5'),
];

/**
 * A call that cannot tell what was heard. The caller answers one request after the other with yeses, or
 * says nothing, until the call says that it gives up on it, and goes on with other things.
 */
async function givenUpWalk(mode: Mode, seed: number): Promise<RecordedCall> {
  const choices = seeded(seed * 6_007);
  const on = new RecordedCall(mode, 'fail-closed', readsNothingIn(seed));
  for (const [words, reply] of REPLIES) on.call.reply(words, reply);
  await on.linked();
  for (let request = 0; request < 4; request += 1) {
    const { register } = on.call.fakes;
    await on.says(ASK_FOR_ONE);
    const silent = choices.below(3);
    for (let answer = 0; answer < 3; answer += 1) {
      await (answer < silent ? on.waits(7_000) : on.says('Yes.'));
    }
    const lost = choices.below(3) === 0;
    if (lost) {
      await on.happens('the register stops', () => register.setAvailability('stale'), false);
    }
    for (let more = 0; more < 4; more += 1) await choices.pick(AFTER_GIVING_UP)(on, choices);
    if (lost) await on.happens('the register is back', () => register.setAvailability(null), true);
    await on.says('No.');
  }
  return on;
}

describe.each(['staffed', 'solo'] as const)(
  '[T12][F05] a %s call that cannot tell what was heard',
  (mode) => {
    it.each(SEEDS)(
      '[T12][F05] walk %i: once the call reads the question no more by itself, a line names its keys from the second failure in a row on and not before',
      async (seed) => {
        expectNoBreach(await givenUpWalk(mode, seed));
      },
    );

    it('[T12][F05] together the walks come to the giving up, to a first failure after it, and to one that names the keys of the request', async () => {
      const lines: string[] = [];
      for (const seed of SEEDS) {
        const { record } = await givenUpWalk(mode, seed);
        for (const event of record) if (event.kind === 'line') lines.push(event.text);
      }
      const said = lines.join('\n');
      for (const kind of [
        /^I still cannot tell whether you heard the whole question, so I cannot send this request\./m,
        /^(?:Sorry, I didn't catch that\. Please say it again\.|I can't help with that\. Say help to hear what you can ask\.)$/m,
        / Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it\.$/m,
        /^(?:Sorry, I didn't catch that|I can't help with that|You can use the keypad instead)\. Say repeat or press 7 to try again, or say no or press 2 to cancel it\.$/m,
      ]) {
        expect(kind.test(said), String(kind)).toBe(true);
      }
    });
  },
);

describe.each(
  (['staffed', 'solo'] as const).flatMap((mode) =>
    (['event', 'scripted', 'fail-closed'] as const).map((tracker) => [mode, tracker] as const),
  ),
)('[T12][F08] a %s call, %s tracker', (mode, tracker) => {
  it.each(SEEDS)(
    '[T12][F08] walk %i: no line in answer to speech, and none that the call says by itself, names a key where only words are asked for',
    async (seed) => {
      expectNoBreach(await walk(mode, tracker, seed));
    },
  );
});

describe('[T12][F08] the walks', () => {
  it('[T12][F08] together they come to every kind of line that is looked at, in answer to speech, to a key and to nothing', async () => {
    const lines: Extract<CallEvent, { kind: 'line' }>[] = [];
    for (const mode of ['staffed', 'solo'] as const) {
      for (const seed of SEEDS) {
        const { record } = await walk(mode, 'scripted', seed);
        lines.push(...record.filter((event) => event.kind === 'line'));
      }
    }
    for (const before of ['speech', 'key', 'nothing'] as const) {
      expect(lines.filter((line) => line.before === before).length, before).toBeGreaterThan(50);
    }
    const said = lines.map(({ text }) => text).join('\n');
    for (const kind of [
      /Ask the cashier to change two packets to one\?/,
      /Do you want to withdraw your request/,
      /^A request is already open\./m,
      /^Sorry, I didn't catch that\./m,
      /^I can't help with that\./m,
      /^I cannot check the bill right now, so I cannot read your request back\./m,
      /^The message was interrupted three times/m,
      /^In the keypad menu, please use the keys\./m,
      /^Speech is paused\./m,
      /^Your basket is marked ready/m,
      /press 1 for yes, 2 for no/,
      /declined your request/,
    ]) {
      expect(kind.test(said), String(kind)).toBe(true);
    }
    const byItself = lines
      .filter(({ before }) => before === 'nothing')
      .map(({ text }) => text)
      .join('\n');
    for (const alert of [
      /^(?:Two|Three) boxes of tea are on the register\.$/m,
      /^Rice now has a discount of \w+ rupees\.$/m,
    ]) {
      expect(alert.test(byItself), `an alert, ${String(alert)}`).toBe(true);
    }
    for (const read of [
      /^Instant coffee, two packets, four hundred eighty rupees\. Rice, /m,
      /^Tea(?: again)?\. (?:Two|Three) boxes now, /m,
      /^Rice now has a discount of \w+ rupees\. It costs [a-z ]+ rupees now\.$/m,
    ]) {
      expect(read.test(byItself), `read by itself, ${String(read)}`).toBe(true);
    }
  });
});
