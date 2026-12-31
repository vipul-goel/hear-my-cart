import { lateEnoughMs, relayFrame, turnPrompt } from '../../support/mock-relay-caller/index.js';
import { expect } from 'vitest';

import { expectDemoStarted, openShop, type Shop } from '../solo/helpers/index.js';
import {
  APPLIED,
  CONNECTED,
  NUMBER_A,
  TOTAL_A,
  WAITING_FOR_CASHIER,
  playingMs,
  plainAnswer,
  totalLine,
  type Caller,
  type Cashier,
  type ModelAnswer,
  type World,
} from '../staffed/helpers/index.js';
import {
  asksForCode,
  expectFirstLaneQuestion,
  expectNoKey,
  expectNoProductBeforeLink,
  inWords,
  received,
} from '../staffed/spoken-support.js';
import { expectNoKeypadCharacter } from './voice-call.js';
import { wordsIn } from './spoken-support.js';

/*
 * What the tests of the first words after a link share. The moment of the link is the cashier's
 * accept, or the start of a demo. Words that come after it are used only when a report of their
 * beginning, as the first sign, came the guard window or more after it and 2,520 ms or more after any
 * other words, and the words themselves came 2,520 ms and 600 ms for each of them after it; or when
 * earlier words came 2,520 ms or more after it. A digit counts as two words, and a final prompt with
 * no word in it as no words at all. The rule rests on an assumption: that from the beginning of an
 * utterance to its words the platform needs no longer than that. So every sign of speech and every
 * word here is sent at a time the test chooses, counted in milliseconds from that moment. Nothing but
 * `at` moves the time once a call is linked, and it checks that the clock stands where the test says.
 */

/** What the caller hears in place of an answer: the first time, and from the second in a row on. */
export const SAY_AGAIN = 'I did not catch that. Please say it again.';
export const SAY_AGAIN_WITH_KEYS =
  'I did not catch that. Press the hash key for the keypad menu, or 0 for help.';

const asksAgain = (line: string | undefined): boolean =>
  line === SAY_AGAIN || line === SAY_AGAIN_WITH_KEYS;

/** The guard window after the moment, by default. No setting makes it shorter for this rule. */
export const GUARD_MS = 300;
/** The event that the caller began to speak tells nothing when it is closer to the words than this. */
export const KNOWN_START_MS = 50;
/**
 * Words that come so long after the moment show that the next words began after it. A report that the
 * caller began shows nothing when other words came less than this before it.
 */
export const HANDED_OVER_MS = 2_520;

/** Longer than anybody needs to say so many words, counted from the moment. It shows nothing. */
export function longEnoughMs(words: number): number {
  return 2_000 + 600 * words;
}

/**
 * The words of an utterance whose beginning was reported in time are used from here on, counted from
 * the moment. Before it they came too soon for as many as they are, and the report shows nothing.
 */
export function countsFromMs(words: number): number {
  return 2_520 + 600 * words;
}

/** Seven words. The unusual ones are in no fixed line of the log. */
export const SENTENCE = 'is the marmalade next to the trombone';
export const SENTENCE_LONG_MS = longEnoughMs(7);
export const SENTENCE_COUNTS_MS = 6_720;
/** What a caller says right after the sentence. */
export const SECOND_SENTENCE = 'and the trombone costs more';
/** Four words. */
export const TOTAL_QUESTION = 'What is my total?';
export const TOTAL_COUNTS_MS = 4_920;

/** Said before the total while nothing is on the bill, as in a demo before its first scan. As built. */
const EMPTY_BILL = 'No items are on the bill.';

/** Longer than any line waits for the caller to be quiet. */
const QUIET_MS = 5_000;

/** How many times lines are heard out on the way to one time, before the test gives up. */
const MOST_LINES = 20;

/** The digits of the code that some utterances here hold, as numerals and in words. */
const CODE_FORMS = ['482156', 'foureighttwoonefivesix'];
const PART_OF_CODE = /\b(?:482|156)\b/;
const ANY_DIGIT =
  /\p{Nd}|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/iu;

/** What the model makes of every utterance here: a question about the total. */
const TOTAL_ANSWER = plainAnswer({ kind: 'query', field: 'total' });

/** The signs of a prompt that is not final and says where in the caller's turn it stands. */
type TurnSign = 'turnStart' | 'turnInterim' | 'turnEnd' | 'turnUnknown';

/** The signs that a caller is speaking. Only `speaking` and `turnStart` can show a beginning. */
export type Sign = 'speaking' | 'stopped' | 'unreadable' | 'partial' | 'interrupt' | TurnSign;

/** What the platform says of the turn in each of them. The last is a word it is not known to say. */
const TURN_STATES: Readonly<Record<TurnSign, string>> = {
  turnStart: 'start',
  turnInterim: 'interim',
  turnEnd: 'end',
  turnUnknown: 'started',
};

export const SIGN_NAMES: Readonly<Record<Sign, string>> = {
  turnStart: 'a partial prompt that starts the turn',
  turnInterim: 'a partial prompt in the middle of the turn',
  turnEnd: 'a partial prompt that ends the turn',
  turnUnknown: 'a partial prompt with a turn state nobody knows',
  speaking: 'the event that the caller began to speak',
  stopped: 'the event that the caller stopped speaking',
  unreadable: 'the event of the caller’s speech with a value nobody knows',
  partial: 'a partial prompt',
  interrupt: 'an interruption by the caller’s voice',
};

/** Gives one sign. No time passes, and nothing is said for it. */
export async function giveSign(world: World, caller: Caller, sign: Sign): Promise<void> {
  switch (sign) {
    case 'speaking':
      caller.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
      break;
    case 'stopped':
      caller.relay.sendInfo({ name: 'clientSpeaking', value: 'off' });
      break;
    case 'unreadable':
      caller.relay.sendInfo({ name: 'clientSpeaking', value: 'started' });
      break;
    case 'partial':
      caller.relay.sendFrame(relayFrame('promptPartial', { text: 'is the marmalade' }));
      break;
    case 'turnStart':
    case 'turnInterim':
    case 'turnEnd':
    case 'turnUnknown':
      caller.relay.sendFrame(
        turnPrompt('is the marmalade', { last: false, turnState: TURN_STATES[sign] }),
      );
      break;
    case 'interrupt':
      expect(await caller.interrupt()).toEqual([]);
      return;
  }
  await world.settle();
  expect(caller.heard(), 'nothing is said for a sign of speech').toEqual([]);
}

/** One final prompt, now, and every line it brings with no time passing. */
export async function sendWords(world: World, caller: Caller, text: string): Promise<string[]> {
  const before = received(world, caller, 'prompt');
  caller.relay.sendFrame(relayFrame('promptFinal', { text }));
  await world.settle();
  expect(received(world, caller, 'prompt'), 'the server got the words').toBe(before + 1);
  return caller.heard();
}

/** Words as most of them came on live calls: the event, a while, the other event, the words. */
async function sayAsLive(world: World, caller: Caller, text: string): Promise<string[]> {
  await giveSign(world, caller, 'speaking');
  await world.pass(700);
  await giveSign(world, caller, 'stopped');
  await world.pass(1);
  return sendWords(world, caller, text);
}

/** One utterance: when its words come, and the signs before them. All from the moment on. */
export interface Utterance {
  readonly text: string;
  readonly wordsAt: number;
  readonly signs?: readonly { readonly sign: Sign; readonly at: number }[];
  /**
   * Set when the caller speaks already at the link: the line that says the call is linked can wait for
   * quiet then, and be said with the answer to these words, or after it. Without this, it must have
   * been heard before the words.
   */
  readonly openingMayWait?: boolean;
}

/** A call that is linked to a bill, with its own clock that begins at the link. */
export class LinkedCall {
  readonly world: World;
  readonly caller: Caller;
  readonly #totalPaise: () => number;
  readonly #linkedAt: number;
  readonly #expectOpening: (lines: readonly string[]) => void;
  #opened = false;
  /** How many utterances in a row were not used. */
  #notUsed = 0;

  constructor(
    world: World,
    caller: Caller,
    parts: {
      /** The total of the caller's bill at the moment. That of a demo grows while it is scanned. */
      readonly totalPaise: () => number;
      readonly linkedAt: number;
      readonly expectOpening: (lines: readonly string[]) => void;
      /** True when the line that says the call is linked was heard already. */
      readonly opened?: boolean;
    },
  ) {
    this.world = world;
    this.caller = caller;
    this.#totalPaise = parts.totalPaise;
    this.#linkedAt = parts.linkedAt;
    this.#expectOpening = parts.expectOpening;
    this.#opened = parts.opened ?? false;
    this.#takeOpening();
  }

  /** What the caller hears of the total of their own bill as it stands now. */
  #totalNow(): string {
    const totalPaise = this.#totalPaise();
    return totalPaise === 0 ? `${EMPTY_BILL} ${totalLine(0)}` : totalLine(totalPaise);
  }

  /**
   * The line that says the call is linked. It is said at the link, but waits for the caller to be
   * quiet when a sign of speech came just before.
   */
  #takeOpening(): void {
    if (this.#opened) return;
    const lines = this.caller.heard();
    if (lines.length === 0) return;
    this.#expectOpening(lines);
    this.#opened = true;
  }

  /** Milliseconds since the link. */
  now(): number {
    return this.world.scheduler.now() - this.#linkedAt;
  }

  /**
   * The time passes until so many milliseconds after the link. A line that has the time to play to
   * its end does so; one that has not is still playing.
   */
  async at(ms: number): Promise<void> {
    expect(this.now(), 'a time still to come').toBeLessThanOrEqual(ms);
    for (let turns = 0; ; turns += 1) {
      if (turns > MOST_LINES) throw new Error('The call does not stop talking on the way.');
      const playing = this.caller.playing().reduce((sum, line) => sum + playingMs(line), 0);
      if (playing === 0 || playing > ms - this.now()) break;
      await this.caller.hearOut();
      this.#takeOpening();
    }
    await this.world.pass(ms - this.now());
    this.#takeOpening();
    expect(this.now(), 'the time since the link').toBe(ms);
  }

  /** The signs and then the words, each at its time. Gives what the call says to the words. */
  async utter(
    { text, wordsAt, signs = [], openingMayWait = false }: Utterance,
    answer: ModelAnswer = TOTAL_ANSWER,
  ): Promise<string[]> {
    // If the words are used, the model has an answer, so that a wrong use of them is seen as such.
    this.world.model.whenAsked(text, answer);
    for (const { sign, at } of signs) {
      await this.at(at);
      await giveSign(this.world, this.caller, sign);
    }
    await this.at(wordsAt);
    if (!openingMayWait) {
      expect(this.#opened, 'the caller heard that the call is linked').toBe(true);
    }
    // As live: the event that the caller stopped is the last message before the words.
    const given = signs.map(({ sign }) => sign);
    if (given.includes('speaking') && !given.includes('stopped')) {
      await giveSign(this.world, this.caller, 'stopped');
    }
    expect(this.now(), 'the words come at their time').toBe(wordsAt);
    const lines = await sendWords(this.world, this.caller, text);
    if (this.#opened || asksAgain(lines[0])) return lines;
    this.#expectOpening(lines.slice(0, 1));
    this.#opened = true;
    return lines.slice(1);
  }

  /** The words were used: the model got exactly them, and the caller heard its answer. */
  async expectUsed(utterance: Utterance): Promise<void> {
    const asked = this.world.model.asked();
    expect(await this.utter(utterance)).toEqual([this.#totalNow()]);
    this.#notUsed = 0;
    expect(this.world.model.asked(), 'what the model was given').toEqual([
      ...asked,
      utterance.text,
    ]);
  }

  /**
   * Words with a code in them were used: the call worked them out, by the model or with a fixed
   * answer. The model got the digits neither then nor with the next question, whose context can hold
   * earlier turns. `redacted` is what is left of the words without the digits.
   */
  async expectUsedWithoutDigits(utterance: Utterance, redacted: string): Promise<void> {
    const { model } = this.world;
    const before = model.asked().length;
    const contexts: string[] = [];
    const noted: ModelAnswer = (context) => {
      contexts.push(JSON.stringify(context));
      return TOTAL_ANSWER(context);
    };
    model.whenAsked(redacted, noted);
    const lines = await this.utter(utterance, noted);
    expect(lines, 'one answer').toHaveLength(1);
    expect(lines.filter(asksAgain), 'the words were used').toEqual([]);
    const given = model.asked().slice(before);
    expect(given.length, 'the model was asked at most once').toBeLessThanOrEqual(1);
    if (given.length === 1) expect(lines).toEqual([this.#totalNow()]);
    for (const text of given) expect(text, 'digits given to the model').not.toMatch(ANY_DIGIT);

    const next = { text: TOTAL_QUESTION, wordsAt: this.now() };
    expect(await this.utter(next, noted)).toEqual([this.#totalNow()]);
    this.#notUsed = 0;
    expect(contexts, 'every question was noted').toHaveLength(given.length + 1);
    for (const context of contexts) {
      const together = context.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      for (const form of CODE_FORMS) expect(together, 'the code').not.toContain(form);
      expect(context, 'a part of the code').not.toMatch(PART_OF_CODE);
    }
  }

  /**
   * The words were not used: the caller is asked to say it again, or, when that has just happened to
   * the words before them too, hears of the keypad. Nothing else came of them.
   */
  async expectNotUsed(utterance: Utterance): Promise<void> {
    const asked = this.world.model.asked();
    const lines = await this.utter(utterance);
    if (this.#notUsed === 0) {
      expect(lines).toEqual([SAY_AGAIN]);
      expectNoKey(lines);
    } else {
      expect(lines, 'the second in a row and each after it').toEqual([SAY_AGAIN_WITH_KEYS]);
    }
    this.#notUsed += 1;
    expect(this.world.model.asked(), 'the model is given nothing').toEqual(asked);
    expectNotLogged(this.world, utterance.text);
  }

  /** The caller pressed a key that did something: the next unused words are the first in a row again. */
  keyActed(): void {
    this.#notUsed = 0;
  }

  /**
   * The next question, straight away and with no sign, is answered as any other. That holds once
   * words have come 2,520 ms or more after the link.
   */
  async expectNextAnswered(): Promise<void> {
    await this.expectUsed({ text: TOTAL_QUESTION, wordsAt: this.now() });
  }

  /**
   * The next question, straight away and with no sign, after unused words that came at this time:
   * answered when they came 2,520 ms or more after the link. When they came sooner it is not used
   * either, and one that is certainly begun later is answered. Gives how often the caller was asked
   * to say something again meanwhile.
   */
  async expectNextJudged(wordsAt: number): Promise<number> {
    if (wordsAt >= HANDED_OVER_MS) {
      await this.expectNextAnswered();
      return 0;
    }
    await this.expectNextNotUsed();
    await this.expectLaterAnswered();
    return 1;
  }

  /** The next question, straight away and with no sign, is not used either: it is asked for too. */
  async expectNextNotUsed(): Promise<void> {
    await this.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: this.now() });
  }

  /** Words that the caller certainly begins after the link, as live. */
  begunLater(text: string): Utterance {
    const { consentGuardMs } = this.world.config.timing;
    // The caller hears the line out first, and begins longer after the last words than a late report
    // of theirs could come. The words come late enough for as many as they are.
    const from = Math.max(this.now() + HANDED_OVER_MS, GUARD_MS, consentGuardMs) + 500;
    const wordsAt = Math.max(from + 700, lateEnoughMs(text));
    return { text, wordsAt, signs: [{ sign: 'speaking', at: wordsAt - 700 }] };
  }

  /** A question that the caller certainly begins after the link, as live, is answered. */
  async expectLaterAnswered(): Promise<void> {
    await this.expectUsed(this.begunLater(TOTAL_QUESTION));
  }

  /** Nothing more is said by itself, and the caller was asked to say it again so many times. */
  async expectSilence({ askedAgain }: { readonly askedAgain: number }): Promise<void> {
    await this.caller.hearEverythingOut();
    await this.world.pass(QUIET_MS);
    expect(this.caller.heard(), 'nothing more is said by itself').toEqual([]);
    const times = this.caller.lines().filter(asksAgain).length;
    expect(times, 'times the caller was asked to say it again').toBe(askedAgain);
  }
}

/** When the words of two sentences come that both began before the link. */
export const BEGUN_BEFORE: readonly {
  readonly firstAt: number;
  readonly secondAt: number;
}[] = [
  { firstAt: 0, secondAt: 0 },
  { firstAt: 100, secondAt: 250 },
  { firstAt: GUARD_MS - 1, secondAt: GUARD_MS - 1 },
  { firstAt: GUARD_MS - 1, secondAt: GUARD_MS + 50 },
];

/** The caller speaks as the call is linked. `link` is called 700 ms after that began. */
export async function linkedWhileSpeaking(at: BeforeLink): Promise<LinkedCall> {
  await giveSign(at.world, at.caller, 'speaking');
  await at.world.pass(700);
  return at.link();
}

/** Both sentences are kept out, each is asked for again, and a question begun later is answered. */
export async function expectBothKeptOut(
  call: LinkedCall,
  { firstAt, secondAt }: (typeof BEGUN_BEFORE)[number],
): Promise<void> {
  const asked = call.world.model.asked();
  await call.expectNotUsed({ text: SENTENCE, wordsAt: firstAt, openingMayWait: true });
  await call.expectNotUsed({ text: SECOND_SENTENCE, wordsAt: secondAt, openingMayWait: true });
  expect(call.world.model.asked(), 'the model is given neither').toEqual(asked);
  await call.expectLaterAnswered();
  await call.expectSilence({ askedAgain: 2 });
  for (const text of [SENTENCE, SECOND_SENTENCE]) expectNotLogged(call.world, text);
}

/* ------------------------------------------------------------------------------------------ *
 * The log
 * ------------------------------------------------------------------------------------------ */

/** Words of the utterances here that no fixed line of the log has. */
const UNUSUAL = ['marmalade', 'trombone', 'finished', 'bread', 'four', 'eight', 'five', 'six'];

/** Neither the words nor any digit is in the log, and nothing says that the model was asked them. */
export function expectNotLogged(world: World, text: string): void {
  expectNoKeypadCharacter(world.capture);
  // A single word may be part of the log's own words: those are looked for one by one below.
  if (text.includes(' ')) {
    expect(world.capture.lines.join(''), 'the sentence in the log').not.toContain(text);
  }
  const logged = wordsIn(world);
  const spoken = text.toLowerCase().split(/[^\p{L}]+/u);
  expect(
    UNUSUAL.filter((word) => spoken.includes(word) && logged.has(word)),
    'its words in the log',
  ).toEqual([]);
}

type LogRecord = Readonly<Record<string, unknown>>;

/** The logger's own fields and the random handles, which differ from call to call. */
const OWN_FIELDS = ['time', 'call', 'sentId'];

/** What the log gained since it had `from` lines, without the logger's time and random handles. */
export function loggedSince({ capture }: World, from: number): LogRecord[] {
  return capture
    .records()
    .slice(from)
    .map((record) =>
      Object.fromEntries(Object.entries(record).filter(([field]) => !OWN_FIELDS.includes(field))),
    );
}

/** Every number in a value, at any depth, by the name of its field. The level is the logger's. */
function numbersIn(value: unknown, field = ''): string[] {
  if (typeof value === 'number') return field === 'level' ? [] : [field];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([name, inner]) => numbersIn(inner, name));
}

/** The line with the time from a final prompt to the first text of its reply. */
export function isReplyLatency({ msg, measure }: LogRecord): boolean {
  return msg === 'latency' && measure === 'reply';
}

/**
 * Every number in the lines but one: the duration in a line of the reply latency. The server measures
 * that for every prompt that gets a reply (docs/TRD.md, section 16), from the prompt on, so it tells
 * nothing of when the caller began nor of the words. Any other number, in that line too, is given.
 */
export function numbersLogged(trace: readonly LogRecord[]): string[] {
  return trace.flatMap((record) =>
    numbersIn(
      isReplyLatency(record)
        ? Object.fromEntries(Object.entries(record).filter(([field]) => field !== 'durationMs'))
        : record,
    ),
  );
}

/* ------------------------------------------------------------------------------------------ *
 * The ways to the moment
 * ------------------------------------------------------------------------------------------ */

/** A call just before its link, with nothing playing. No time passes in `link` itself. */
export interface BeforeLink {
  readonly shop: Shop;
  readonly world: World;
  readonly caller: Caller;
  readonly link: () => Promise<LinkedCall>;
}

/** What a test may set on the server. With nothing set, every time is that of production. */
export interface Settings {
  /** `CONSENT_GUARD_MS`, in milliseconds. */
  readonly guardMs?: number;
}

/** A shop whose guard window is the default, or the one given. */
async function openShopWith({ guardMs }: Settings): Promise<Shop> {
  const shop = await openShop(guardMs === undefined ? {} : { CONSENT_GUARD_MS: String(guardMs) });
  const { consentGuardMs } = shop.world.config.timing;
  expect(consentGuardMs, 'the guard window that is set').toBe(guardMs ?? GUARD_MS);
  return shop;
}

/** A caller who said the code and yes, with no key pressed, and heard that the call waits. */
export async function inWait({
  shop: given,
  number = NUMBER_A,
  ...settings
}: Settings & { readonly shop?: Shop; readonly number?: string } = {}): Promise<
  BeforeLink & { readonly cashier: Cashier }
> {
  const shop = given ?? (await openShopWith(settings));
  const { world } = shop;
  const cashier = await world.openLane();
  const caller = await world.dial(number);
  await caller.hearEverythingOut();
  expect(asksForCode(await sayAsLive(world, caller, 'code')), 'the code is asked for').toBe(true);
  await caller.hearEverythingOut();
  expect(await cashier.issueCode()).toEqual(APPLIED);
  const question = await sayAsLive(world, caller, inWords(cashier.code()));
  expectFirstLaneQuestion(question, cashier.lane);
  await caller.hearEverythingOut();
  await world.pass(1_000);
  expect(await sayAsLive(world, caller, 'Yes.')).toEqual([WAITING_FOR_CASHIER]);
  await caller.hearEverythingOut();
  // The cashier takes a moment, so that these words are long over at the link.
  await world.pass(HANDED_OVER_MS);
  expect(caller.heard()).toEqual([]);
  return {
    shop,
    world,
    caller,
    cashier,
    async link() {
      const linkedAt = world.scheduler.now();
      expect(await cashier.acceptPair()).toEqual(APPLIED);
      expect(world.scheduler.now(), 'the accept takes no time').toBe(linkedAt);
      expect(world.services.pairing.linkOf(caller.handle)?.lane).toBe(cashier.lane);
      return new LinkedCall(world, caller, {
        totalPaise: () => TOTAL_A,
        linkedAt,
        expectOpening(lines) {
          expect(lines).toEqual([CONNECTED]);
          expectNoProductBeforeLink(world, caller, cashier);
        },
      });
    },
  };
}

/** A caller who has heard the welcome out. 1, or words for the demo, start one. */
export async function atWelcome(
  by: 'key' | 'words' = 'key',
  settings: Settings = {},
): Promise<BeforeLink> {
  const shop = await openShopWith(settings);
  const { world } = shop;
  const caller = await world.dial(NUMBER_A);
  await caller.hearEverythingOut();
  expect(caller.heard()).toEqual([]);
  return {
    shop,
    world,
    caller,
    async link() {
      if (by === 'words') {
        await giveSign(world, caller, 'speaking');
        await world.pass(700);
        await giveSign(world, caller, 'stopped');
      }
      const linkedAt = world.scheduler.now();
      const lines =
        by === 'key' ? await caller.press('1') : await sendWords(world, caller, 'the demo');
      expect(world.scheduler.now(), 'the start takes no time').toBe(linkedAt);
      const demo = shop.demoOf(caller);
      expect(demo.bill()).toMatchObject({ state: 'SCANNING', lines: [], totalPaise: 0 });
      // The line of the start may wait for the caller to be quiet, as at the link to a lane.
      if (lines.length > 0) expectDemoStarted(lines);
      return new LinkedCall(world, caller, {
        totalPaise() {
          const basket = demo.bill();
          if (basket === null) throw new Error('The demo is over.');
          return basket.totalPaise;
        },
        linkedAt,
        opened: lines.length > 0,
        expectOpening: expectDemoStarted,
      });
    },
  };
}

/** The signs that show that somebody speaks, and not since when. */
export const NO_STARTS: readonly Sign[] = [
  'partial',
  'turnInterim',
  'turnEnd',
  'turnUnknown',
  'interrupt',
  'stopped',
  'unreadable',
];
/** The two reports that the caller began to speak. */
export const REPORTS: readonly Sign[] = ['speaking', 'turnStart'];

/** Every way in which a call comes to its bill. */
export const STARTS: readonly {
  readonly start: string;
  readonly open: (settings?: Settings) => Promise<BeforeLink>;
  /**
   * Those of NO_STARTS that are surely signs of speech here. An interruption after a key may be the
   * key's own (docs/TRD.md, section 20). Then it is no sign, and the start is just as unknown; but
   * what depends on its being one is not tested there.
   */
  readonly sureSigns: readonly Sign[];
  /**
   * From when on a report shows a beginning: from the end of the guard window. Where words made the
   * start, they came at that very moment, and a report shows nothing until 2,520 ms after them.
   */
  readonly reportsFromMs: number;
}[] = [
  {
    start: 'a staffed call, from the cashier’s accept',
    open: (settings) => inWait(settings),
    sureSigns: NO_STARTS,
    reportsFromMs: GUARD_MS,
  },
  {
    start: 'a solo demo, from the 1 that starts it',
    open: (settings) => atWelcome('key', settings),
    sureSigns: NO_STARTS.filter((sign) => sign !== 'interrupt'),
    reportsFromMs: GUARD_MS,
  },
  {
    start: 'a solo demo, from the words that start it',
    open: (settings) => atWelcome('words', settings),
    sureSigns: NO_STARTS,
    reportsFromMs: HANDED_OVER_MS,
  },
];

/** The same utterance, begun and said so much later. */
export function later(utterance: Utterance, byMs: number): Utterance {
  return {
    ...utterance,
    wordsAt: utterance.wordsAt + byMs,
    signs: (utterance.signs ?? []).map(({ sign, at }) => ({ sign, at: at + byMs })),
  };
}

/** Opens a call and links it. */
export async function linked(
  open: (settings?: Settings) => Promise<BeforeLink>,
  settings?: Settings,
): Promise<LinkedCall> {
  return (await open(settings)).link();
}
