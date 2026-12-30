import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  piece,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import { MAX_INTERRUPTED_READBACKS, READ_AGAIN_REASONS, type PlaybackTracker } from '../types.js';
import {
  GUARD_MS,
  NOT_COUNTED,
  TOO_EARLY,
  YES_OR_NO,
  eventTracker,
  harness,
  type CallHarness,
  type Track,
} from './test-support.js';

/*
 * Whole calls at random, on which the platform keeps to one thing: from the beginning of an utterance
 * to its words it takes at most 2,520 ms and 600 ms for each word (docs/FEATURES.md, section 6.5;
 * docs/TEST_PLAN.md, T06). Everything else happens in any order. Messages are reported in pieces that
 * end anywhere. Signs of the caller come late, twice, for no words or not at all. Unfinished prompts,
 * other words, keys, interruptions and errors come at any time. Many utterances begin within a few
 * milliseconds of the moment from which a yes counts, and many take all the time they may.
 *
 * When each utterance began is known here from the play itself, and the call never knows it.
 */

/** The most the platform takes from the beginning of these words to handing them over. */
const mostMs = (words: string): number => 2_520 + 600 * words.split(' ').length;

/** The messages a request is read with. Each asks its question last, and says at most how to answer. */
const READINGS = [
  'Ask the cashier to change two packets to one? Press 1 after the prompt.',
  'You have two packets. Is that right? Shall one be taken off? Say yes or no. Or press 1.',
  'Shall I ask the cashier?',
] as const;
const YES = ['yes', 'yes please', 'yes send it'];
const NO = ['no', 'no thanks'];
const OTHER_WORDS = ['um', 'one moment', 'how many packets are there', ''];

/** Even numbers from 0 up to 1 for a seed, the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A line the platform was sent. */
interface Line {
  readonly text: string;
  /** When the piece was reported in which its question ends; null until then. */
  askedAt: number | null;
  /** When it was over, with nothing cut off; null until then. */
  heardAt: number | null;
}

interface Stretch {
  readonly lines: Line[];
  /** What is still to be played: a piece, and the readings whose question ends in it. */
  readonly pieces: { readonly text: string; readonly asks: readonly Line[] }[];
}

interface Utterance {
  readonly beganAt: number;
  readonly words: string;
}

/** The answers that the caller of a platform gives, by word and by key. */
interface Answers {
  readonly words: readonly string[];
  readonly keys: readonly string[];
  /** How often a message that was heard to its end is followed at once by a sound of the caller. */
  readonly mumbles?: number;
}

interface Event {
  readonly at: number;
  readonly order: number;
  readonly run: () => void;
}

/**
 * One platform and one caller, on one call or on several at once that get the same messages at the
 * same times. What the platform says is what the first of them has sent.
 */
class Platform {
  readonly calls: readonly CallHarness[];
  readonly lines: Line[] = [];
  readonly answers: Answers;
  /** False once the calls are no longer to go on. */
  running = true;
  /**
   * True once the calls have sent lines in other words that are compared as the same. No one platform
   * could say both, and what each call knows of its own line would no longer be what was played.
   */
  otherWords = false;
  private readonly random: () => number;
  private readonly events: Event[] = [];
  private order = 0;
  private waiting: Line[] = [];
  private playing: Stretch | null = null;
  private starting = false;
  /** When the words of the utterance before this one come: words come in the order they are said. */
  private wordsDueAt = 0;

  /** Every message for the calls passes here. */
  hear: (wire: Wire) => void = (wire) => {
    for (const call of this.calls) call.hear(wire);
  };
  /** What a line that a call has just sent is held against those of the other calls as: itself. */
  comparedAs: (text: string, call: CallHarness) => string = (text) => text;
  /** Given each utterance as its words are about to come, and what brings them. */
  wordsCome: (utterance: Utterance, bring: () => void) => void = (_utterance, bring) => {
    bring();
  };

  constructor(seed: number, calls: readonly CallHarness[], answers: Answers) {
    this.random = seeded(seed);
    this.calls = calls;
    this.answers = answers;
    this.ask();
    this.sometimes();
  }

  get now(): number {
    return this.calls[0]?.scheduler.now() ?? 0;
  }
  chance(share: number): boolean {
    return this.random() < share;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.random() * items.length)] as T;
  }
  between(least: number, most: number): number {
    return Math.floor(least + this.random() * (most - least + 1));
  }

  /** The last line sent, but for the one that asks for a yes or a no to the question before it. */
  lastSaid(): Line | undefined {
    return this.lines.findLast(({ text }) => text !== YES_OR_NO);
  }

  /** Time goes on for this long, with whatever is due at its very time. */
  run(ms: number, after: () => void = () => undefined): void {
    const until = this.now + ms;
    while (this.running) {
      this.events.sort((one, other) => one.at - other.at || one.order - other.order);
      const timers = this.calls.map(({ scheduler }) => scheduler.nextDeadline() ?? Infinity);
      const at = Math.min(until, this.events[0]?.at ?? Infinity, ...timers);
      if (at >= until) return;
      for (const { scheduler } of this.calls) scheduler.advanceTo(at);
      this.collect();
      if ((this.events[0]?.at ?? Infinity) <= at) this.events.shift()?.run();
      if (!this.running) return;
      this.collect();
      after();
    }
  }

  private in(ms: number, run: () => void): void {
    this.order += 1;
    this.events.push({ at: this.now + ms, order: this.order, run });
  }

  /** Something is asked of the caller whenever nothing is. */
  private ask(): void {
    if (this.calls[0]?.session.gate.pending() === null) {
      const words = this.pick(READINGS);
      for (const call of this.calls) call.ask({ readback: () => words });
    }
    this.in(this.between(300, 1_500), () => {
      this.ask();
    });
  }

  /** What has nothing to do with the words of the caller. */
  private sometimes(): void {
    this.in(this.between(500, 14_000), () => {
      const roll = this.random();
      if (roll < 0.35) this.press(this.pick(this.answers.keys));
      else if (roll < 0.5) this.hear(this.pick([CALLER_ON, CALLER_OFF]));
      else if (roll < 0.6) this.hear(prompt('ye', false));
      else if (roll < 0.63) this.hear(INTERRUPT);
      else if (roll < 0.65) this.hear(PLATFORM_ERROR);
      else if (roll < 0.7) this.say();
      this.sometimes();
    });
  }

  private say(): void {
    for (const call of this.calls) call.say('answer', 'Tea was scanned.');
  }

  private press(key: string): void {
    this.hear(keyPress(key));
    // The key cuts off what is being said, as a rule.
    if (this.chance(0.8)) this.cutOff();
  }

  /** The platform takes what the calls have sent. */
  private collect(): void {
    const [texts = [], ...others] = this.calls.map((call) => {
      call.send();
      return call.fresh();
    });
    const [compared, ...rest] = [texts, ...others].map((sent, index) =>
      sent.map((text) => this.comparedAs(text, this.calls[index] as CallHarness)),
    );
    for (const other of rest) expect(other, 'the calls send the same').toEqual(compared);
    if (others.some((sent) => sent.join('\n') !== texts.join('\n'))) {
      this.otherWords = true;
      this.running = false;
      return;
    }
    for (const text of texts) {
      const line: Line = { text, askedAt: null, heardAt: null };
      this.lines.push(line);
      if (this.playing !== null && this.chance(0.8)) this.add(this.playing, line);
      else this.waiting.push(line);
    }
    if (this.playing !== null || this.starting || this.waiting.length === 0) return;
    this.starting = true;
    this.in(this.between(50, 400), () => {
      this.starting = false;
      if (this.playing === null && this.waiting.length > 0) this.begin();
    });
  }

  /** Puts a line at the end of what is being said, in pieces that end after its sentences or anywhere. */
  private add(stretch: Stretch, line: Line): void {
    stretch.lines.push(line);
    const words = line.text.split(' ');
    const ends = words.length - 1;
    const roll = this.random();
    const after = new Set<number>([ends]);
    for (let index = 0; index < ends && roll >= 0.2; index += 1) {
      const sentence = /[.?!]$/u.test(words[index] ?? '');
      if (roll < 0.75 ? sentence : this.chance(0.2)) after.add(index);
    }
    const question = words.findLastIndex((word) => word.endsWith('?'));
    const asks = (READINGS as readonly string[]).includes(line.text) ? question : -1;
    let from = 0;
    for (let index = 0; index < words.length; index += 1) {
      if (!after.has(index)) continue;
      const text = words.slice(from, index + 1).join(' ');
      stretch.pieces.push({ text, asks: asks >= from && asks <= index ? [line] : [] });
      if (this.chance(0.05)) stretch.pieces.push({ text: '', asks: [] });
      from = index + 1;
    }
  }

  private begin(): void {
    const stretch: Stretch = { lines: [], pieces: [] };
    for (const line of this.waiting.splice(0)) this.add(stretch, line);
    this.playing = stretch;
    this.hear(SPEECH_ON);
    if (this.chance(0.25)) this.speaksIn(this.between(0, 4_000));
    this.playOn(stretch);
  }

  private playOn(stretch: Stretch): void {
    this.in(this.between(40, 900), () => {
      if (this.playing !== stretch) return;
      const next = stretch.pieces.shift();
      if (next === undefined) return;
      this.hear(piece(next.text));
      for (const line of next.asks) {
        line.askedAt = this.now;
        // Many callers answer about when the question is over.
        if (this.chance(0.8)) {
          const soon = [-200, -100, -50, -2, -1, -1, 0, 0, 1, 50, 300, 800, 2_000];
          this.speaksIn(GUARD_MS + this.pick(soon));
        }
      }
      if (stretch.pieces.length > 0) {
        this.playOn(stretch);
        return;
      }
      for (const line of stretch.lines) line.heardAt = this.now;
      this.playing = null;
      this.hear(SPEECH_OFF);
      const { mumbles } = this.answers;
      if (mumbles !== undefined && this.chance(mumbles)) {
        this.in(this.between(0, GUARD_MS + 20), () => this.hear(prompt('ye', false)));
      }
    });
  }

  /** What is being said stops, with a part of its next piece, and nothing that waits is said. */
  private cutOff(): void {
    if (this.playing === null) return;
    const next = this.playing.pieces[0]?.text ?? '';
    this.playing = null;
    this.waiting = [];
    for (const wire of [SPEECH_OFF, piece(next.split(' ')[0] ?? ''), INTERRUPT]) this.hear(wire);
  }

  private speaksIn(ms: number): void {
    this.in(ms, () => {
      this.speaks();
    });
  }

  private speaks(): void {
    const words = this.pick(this.answers.words);
    const utterance: Utterance = { beganAt: this.now, words };
    const most = mostMs(words);
    const takes = this.pick([most, most, most - 1, this.between(300, most)]);
    const dueAt = Math.max(this.now + takes, this.wordsDueAt);
    // Held up by the words before them, these would take longer than they may: they do not come.
    if (dueAt > this.now + most) return;
    this.wordsDueAt = dueAt;
    const forMs = dueAt - this.now;

    if (this.chance(0.35)) this.in(this.between(0, 300), () => this.hear(CALLER_ON));
    if (this.chance(0.15)) this.in(this.between(0, forMs + 1_000), () => this.hear(CALLER_ON));
    if (this.chance(0.3)) this.in(this.between(300, forMs + 300), () => this.hear(CALLER_OFF));
    while (this.chance(0.3)) {
      const unfinished = prompt(words.split(' ')[0] ?? '', false);
      const wire = this.chance(0.5) ? unfinished : { ...unfinished, turnState: 'start' };
      this.in(this.between(0, forMs), () => this.hear(wire));
    }
    if (this.chance(0.35)) {
      this.in(this.between(0, 250), () => {
        this.cutOff();
      });
    }
    this.in(forMs, () => {
      this.wordsCome(utterance, () => {
        this.hear(prompt(words));
      });
    });
    // The caller goes on, before the words have come or after them.
    if (this.chance(0.2)) this.speaksIn(this.between(1, 3_000));
  }
}

/** The flow works out the words at once, and at times says something for them, or asks back. */
function answering(call: CallHarness, seed: number): void {
  const random = seeded(seed);
  call.onSpeech = ({ turn }, session) => {
    const roll = random();
    if (roll < 0.1) {
      session.speech.say({ priority: 'answer', render: () => 'Do you mean tea?', asksBack: true });
      return;
    }
    if (roll < 0.3) session.speech.say({ priority: 'answer', render: () => 'Two packets.' });
    const reason = READ_AGAIN_REASONS[Math.floor(random() * READ_AGAIN_REASONS.length)];
    session.gate.understood(turn, roll < 0.6 ? undefined : reason);
  };
}

describe('[T06] a yes by the time of its words, on whole calls', () => {
  /**
   * Plays the calls of these seeds, on which a yes alone can send a request, and holds every yes that
   * sends one against when it began and what it was about. Gives how often the calls got where it counts.
   */
  const play = (from: number, to: number, mumbles?: number): Record<string, number> => {
    let begunInTime = 0;
    let beforeTheEnd = 0;
    let withoutASign = 0;
    let atTheMoment = 0;
    let justBefore = 0;
    let begunEarly = 0;
    let afterAPrompt = 0;
    let earlyAfterAPrompt = 0;
    for (let seed = from; seed <= to; seed += 1) {
      const call = harness(eventTracker);
      answering(call, seed);
      const platform = new Platform(seed, [call], {
        words: [...YES, ...YES, 'yes', ...OTHER_WORDS],
        keys: ['5', '3', '7', '#'],
        ...(mumbles === undefined ? {} : { mumbles }),
      });
      let signs = 0;
      const { hear } = platform;
      platform.hear = (wire) => {
        const { type, name, last } = wire;
        if (type === 'interrupt' || name === 'clientSpeaking' || last === false) signs += 1;
        if (last === true) signs = 0;
        hear(wire);
      };
      platform.wordsCome = ({ beganAt, words }, bring) => {
        const question = platform.lastSaid();
        const pending = call.session.gate.pending();
        const armed = pending?.state === 'armed';
        const before = call.told.length;
        const noSign = signs === 0;
        bring();
        const sent = call.told.slice(before).includes('consented');
        const moment = (question?.askedAt ?? NaN) + GUARD_MS;
        const waitedMs = platform.now - beganAt;
        if (!sent) {
          if (!YES.includes(words) || !(beganAt < moment)) return;
          if (!armed) {
            // The question was heard to its end, and that reading was lost since.
            const heard = question !== undefined && question.heardAt !== null;
            if (heard && pending !== null && pending.utteranceId === null) earlyAfterAPrompt += 1;
            return;
          }
          begunEarly += 1;
          if (beganAt === moment - 1 && waitedMs === mostMs(words)) justBefore += 1;
          return;
        }
        const where = `seed ${String(seed)}, ${String(platform.now)}`;
        expect(YES, where).toContain(words);
        expect(READINGS, `${where}: the question is the last thing said`).toContain(question?.text);
        expect(question?.heardAt, `${where}: the message was heard to its end`).not.toBeNull();
        expect(beganAt, `${where}: when the yes began`).toBeGreaterThanOrEqual(moment);
        begunInTime += 1;
        if (noSign) withoutASign += 1;
        if (beganAt === moment) atTheMoment += 1;
        if (beganAt < (question?.heardAt ?? NaN) + GUARD_MS) beforeTheEnd += 1;
        // An unfinished prompt in the guard window has lost the reading that this yes is about.
        if (!armed) {
          expect(pending, where).toMatchObject({ state: 'reading', utteranceId: null });
          afterAPrompt += 1;
        }
      };
      platform.run(90_000);
      const consents = call.told.filter((what) => what === 'consented').length;
      expect(consents, 'and nothing but words has sent it').toBe(
        call.told.filter((what) => what === 'answer consented').length,
      );
    }
    return {
      begunInTime,
      beforeTheEnd,
      withoutASign,
      atTheMoment,
      justBefore,
      begunEarly,
      afterAPrompt,
      earlyAfterAPrompt,
    };
  };

  it('[T06] no order of signs, unfinished prompts, other words, keys, pieces and interruptions lets a yes send the request that began before the end of the question and the guard window', () => {
    const got = play(1, 500);
    expect(got.begunInTime, 'yeses that count').toBeGreaterThan(150);
    expect(got.withoutASign, 'some with no sign of when they began').toBeGreaterThan(50);
    expect(got.atTheMoment, 'some begun at the very moment').toBeGreaterThan(15);
    expect(got.beforeTheEnd, 'some begun over the words after the question').toBeGreaterThan(30);
    expect(got.begunEarly, 'yeses begun too early that found the gate armed').toBeGreaterThan(500);
    expect(got.justBefore, 'some by 1 ms, with words that took all their time').toBeGreaterThan(40);
  });

  it('[T06] nor does one of a caller who often makes a sound as soon as the message is over, of which an unfinished prompt comes in the guard window', () => {
    const got = play(501, 1_000, 0.7);
    expect(got.begunInTime, 'yeses that count').toBeGreaterThan(50);
    expect(got.afterAPrompt, 'some after the prompt lost the reading').toBeGreaterThan(20);
    expect(got.earlyAfterAPrompt, 'yeses begun too early after such a one').toBeGreaterThan(200);
  });
});

describe('[T06] a no, a 1 and a 2 beside a call that takes every unfinished prompt for an interruption, and that cannot tell when a question was over', () => {
  /** The tracker of a phone call, but for what it knows of a part of a line. */
  const wholeLinesOnly: Track = (scheduler, logger) => {
    const tracker = eventTracker(scheduler, logger);
    return {
      variant: tracker.variant,
      utteranceSent: (utterance) => {
        tracker.utteranceSent(utterance);
      },
      observe: (message) => {
        tracker.observe(message);
      },
      answer: (id) => tracker.answer(id),
      stillToBeHeard: (id) => tracker.stillToBeHeard?.(id) === true,
      onChange: (listener) => tracker.onChange(listener),
      observedShapes: () => tracker.observedShapes(),
    };
  };

  /**
   * What the flow was told. The reasons for which a yes to a question that was heard comes to nothing
   * are one here, since which of them it is depends on the moment. The line that the caller hears for
   * it goes by that reason (`lineForAYes`), and is all that differs.
   */
  const SHORT = /^answer (began-early|start-unknown|not-last-said)$/u;
  /** And those of a yes that comes after an unfinished prompt has lost the reading that was heard. */
  const AFTER_A_PROMPT = /^answer (began-early|start-unknown|not-last-said|held|not-armed)$/u;
  /** Where in what the flow was told there is one of these that one call alone holds to be about it. */
  const aboutTheLost = new Set<number>();
  const reasonOf = (what: string, place: number): string | undefined =>
    (aboutTheLost.has(place) ? AFTER_A_PROMPT : SHORT).exec(what)?.[1];
  const toldOf = (call: CallHarness, from = 0): string[] =>
    call.told
      .slice(from)
      .map((what, index) =>
        reasonOf(what, from + index) === undefined ? what : 'answer not counted',
      );
  const seen = (call: CallHarness): unknown => ({
    pending: call.session.gate.pending(),
    told: toldOf(call),
  });
  /**
   * The line right after such a yes is the one for the reason that this very call has given, and is
   * then held to be the same on both calls. Any other line is held against the other call's as it is.
   */
  const lineForAYes = (text: string, call: CallHarness): string => {
    if (text !== NOT_COUNTED && text !== TOO_EARLY) return text;
    const reason = reasonOf(call.told.at(-1) ?? '', call.told.length - 1);
    if (reason === undefined) return text;
    const other = reason === 'not-last-said' || reason === 'held';
    expect(text, reason).toBe(other ? NOT_COUNTED : TOO_EARLY);
    return 'the line for a yes that did not count';
  };

  it('[T06] both do the same at every message and every moment, after an unfinished prompt in the guard window of a question that was heard as well, until a yes counts by the end of its question or after such a prompt', () => {
    const results = new Map<string, number>();
    let inTheWindow = 0;
    let cutIn = 0;
    let onlyByTheQuestion = 0;
    let onlyAfterAPrompt = 0;
    let keysAfterAPrompt = 0;
    let otherLine = 0;
    let compared = 0;
    for (let seed = 1; seed <= 350; seed += 1) {
      aboutTheLost.clear();
      /** Whether a yes can be about a reading that such a prompt has lost. */
      let remembered = false;
      const trackers: PlaybackTracker[] = [];
      const now = harness((scheduler, logger) => {
        const tracker = eventTracker(scheduler, logger);
        trackers.push(tracker);
        return tracker;
      });
      const before = harness(wholeLinesOnly);
      answering(now, seed);
      answering(before, seed);
      const platform = new Platform(20_000 + seed, [now, before], {
        words: ['yes', 'yes', 'yes', ...NO, ...OTHER_WORDS],
        keys: ['1', '1', '1', '1', '2', '5', '7', '3', '#', '*'],
        mumbles: 0.3,
      });
      const where = (): string => `seed ${String(seed)}, ${String(platform.now)}`;
      platform.comparedAs = lineForAYes;

      platform.hear = (wire) => {
        // The two have parted: nothing more is to be compared.
        if (!platform.running) return;
        const pending = before.session.gate.pending();
        expect(now.session.gate.pending(), where()).toEqual(pending);
        const reading = pending?.utteranceId ?? null;
        const from = before.told.length;
        // A new reading ends it, and so do a voice that cuts in, a 1 and a 7.
        if (pending === null || reading !== null || wire.type === 'interrupt') remembered = false;
        const lost = remembered;
        if (wire.digit === '1' || wire.digit === '7') remembered = false;
        now.hear(wire);
        before.hear(wire);
        if (wire.last === false) {
          before.session.gate.interrupted('speaking');
          const heard =
            pending?.state === 'reading' &&
            reading !== null &&
            trackers[0]?.answer(reading) === 'finished';
          if (!heard) {
            if (pending?.state === 'reading') cutIn += 1;
            return;
          }
          // The reading is lost on both, and nothing shows that a yes can still be about it.
          inTheWindow += 1;
          for (const call of [now, before]) {
            expect(call.session.gate.pending(), where()).toEqual({
              ...pending,
              utteranceId: null,
              interruptions: pending.interruptions + 1,
            });
          }
          remembered = pending.interruptions + 1 < MAX_INTERRUPTED_READBACKS;
          return;
        }
        if (lost && wire.type === 'dtmf') keysAfterAPrompt += 1;
        if (lost && wire.voicePrompt === 'yes') {
          // The one difference: the other call knows of no reading that this yes could be about.
          const place = before.told.findIndex(
            (what, index) => index >= from && what.startsWith('answer '),
          );
          expect(before.told[place], where()).toBe('answer not-armed');
          aboutTheLost.add(place);
        }
        const here = toldOf(now, from);
        const there = toldOf(before, from);
        if (here.includes('answer consented') && !there.includes('answer consented')) {
          if (lost) onlyAfterAPrompt += 1;
          else onlyByTheQuestion += 1;
          platform.running = false;
          const answers = there.filter((what) => what.startsWith('answer '));
          expect(answers, where()).toEqual(['answer not counted']);
          return;
        }
        expect(here, where()).toEqual(there);
        const what = wire.type === 'dtmf' ? `key ${String(wire.digit)}` : String(wire.voicePrompt);
        for (const result of here) {
          const name = `${what} while ${pending?.state ?? 'nothing waits'}: ${result}`;
          results.set(name, (results.get(name) ?? 0) + 1);
        }
      };
      platform.run(90_000, () => {
        if (!platform.running) return;
        compared += 1;
        expect(seen(now), where()).toEqual(seen(before));
      });
      if (platform.otherWords) otherLine += 1;
    }
    expect(compared, 'moments at which the two were the same').toBeGreaterThan(40_000);
    expect(otherLine, 'calls no longer compared after lines in other words').toBeLessThan(15);
    expect(inTheWindow, 'unfinished prompts in such a guard window').toBeGreaterThan(30);
    expect(keysAfterAPrompt, 'keys after one').toBeGreaterThan(30);
    expect(onlyAfterAPrompt, 'yeses that count after one').toBeGreaterThan(3);
    expect(cutIn, 'and those that cut in before the end').toBeGreaterThan(500);
    expect(onlyByTheQuestion, 'yeses that count by the end of the question').toBeGreaterThan(3);
    for (const [name, least] of [
      ['key 1 while armed: key consented', 100],
      ['key 1 while armed: key held', 3],
      ['key 1 while reading: key discarded', 40],
      ['key 1 while reading: key reprompted', 40],
      ['key 2 while armed: key cancelled', 30],
      ['key 2 while reading: key cancelled', 20],
      ['no while armed: answer cancelled', 100],
      ['no while reading: answer cancelled', 100],
    ] as const) {
      expect(results.get(name) ?? 0, name).toBeGreaterThan(least);
    }
  });
});
