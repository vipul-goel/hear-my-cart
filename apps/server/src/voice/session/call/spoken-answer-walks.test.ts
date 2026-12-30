import { VersionSchema } from '@hear-my-cart/contracts';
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
  sentencesOf,
} from '../playback/test-support.js';
import { GATE_ANSWER_RESULTS, READ_AGAIN_REASONS, type SpeechTurn } from '../types.js';
import { ANSWER_AWAITED_MS } from './silence.js';
import {
  GIVEN_UP,
  GUARD_MS,
  NOT_COUNTED,
  READBACK,
  TRACKERS,
  WELL_AFTER_MS,
  YES_OR_NO,
  eventTracker,
  harness,
  spokenForMs,
  type CallHarness,
  type Track,
} from './test-support.js';

/*
 * Whole calls at random (docs/TEST_PLAN.md, T06): a platform that plays what it is sent and is cut off
 * by the caller's voice, a caller who speaks at any time, and a flow that answers, asks back, says
 * alerts or says nothing. What was heard, and when the caller began to speak, is known here from the
 * play itself. The call has only the platform's messages, and some of those are lost. The one thing it
 * can rely on is that words come within the time that the rule for a yes allows for them, from the
 * beginning of the utterance on: here the platform gives none that would come later.
 *
 * On some of these calls the caller also presses 1, and the flow at times takes so long over words of
 * the caller that the question is read again in the silence, and asks something back only then. A 1
 * after that question back must send nothing and have the question asked again, and only a 1 after that
 * reading sends the request.
 *
 * On some the platform also reports an error in the very moment of a key or of a yes, before what
 * that brought is sent. The line sent last is then said again, and when it is a question back it must
 * come before the reading that the key or the yes brought, and never after it.
 */

const LIFE_MS = 45_000;
const ASKED_BACK = 'Do you mean tea?';
const YES = ['yes', 'yes please', 'yes send it'];
const OTHER_WORDS = [
  'okay',
  'how many packets are there',
  'yes and add some milk',
  'yes no',
  'maybe',
  'is that right',
  'send',
];

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** A line the platform was sent, and when the caller had heard all of it. */
interface Line {
  readonly text: string;
  /** Which question it is, when it is one: how many had been opened. */
  readonly opened: number;
  /** For a readback, when the piece was played that its question ends in. */
  askedAt: number | null;
  heardAt: number | null;
}

/** What the platform plays and reports as one, and the line that it is of. */
interface Piece {
  readonly line: Line;
  readonly text: string;
}

class Play {
  readonly h: CallHarness;
  readonly random: () => number;
  readonly lines: Line[] = [];
  /** Sent and not begun yet. */
  private queued: Line[] = [];
  /** What is being said, with the pieces of it that are still to come. */
  private playing: { readonly lines: Line[]; pieces: Piece[] } | null = null;
  /** When the caller began the words being spoken now. */
  private beganAt: number | null = null;
  private opened = 0;
  private version = 5;
  private expiresAt = 0;
  private turn: SpeechTurn | null = null;
  /** Whether words of the caller are still open that came after the last question was sent. */
  private openSince = -1;
  /** Whether the flow has asked something back about the words that are open. */
  private askedBack = false;
  consents = 0;
  yeses = 0;
  /** How often the call asked for a yes or a no of its own accord. */
  invited = 0;
  /** Whether the caller of this call presses 1 as well, and the flow at times answers very late. */
  private readonly withOne: boolean;
  /** While true, the flow leaves the words that it is handed as they are, for now. */
  private mute = false;
  /** How often a 1 sent the request. */
  sentByKey = 0;
  /**
   * How often the flow asked something back only once the caller, who had heard the question to its
   * end before speaking, had heard nothing for so long that the question was sent again.
   */
  askedBackLate = 0;
  /** How often a 1 after such a question back was told to the flow as one that did not count. */
  heldAfterLate = 0;
  /** How often a 1 after the reading which that one brought sent the request. */
  sentAfterHeld = 0;
  /**
   * How often nothing stood against such a 1, after any question back that a 1 was held for, so that
   * it had to send the request; and how often something did, such as a bill that had changed.
   */
  countsAfterHeld = 0;
  stoppedAfterHeld = 0;
  /** Whether the platform at times reports an error in the moment of a key or of a yes. */
  private readonly withErrors: boolean;
  /**
   * How often a question back was said again after such an error together with a reading that a key
   * or a yes had brought in that moment.
   */
  askedBackAgainWithReading = 0;
  /** How often a 1 sent the request once those two had been said. */
  sentAfterBoth = 0;

  constructor(track: Track, seed: number, withOne = false, withErrors = false) {
    this.random = seeded(seed);
    this.withOne = withOne;
    this.withErrors = withErrors;
    this.h = harness(track);
    this.h.onSpeech = (turn, session) => {
      this.turn = turn;
      this.openSince = this.lines.length;
      this.askedBack = false;
      if (this.mute) return;
      const roll = this.random();
      if (roll < 0.3) {
        session.speech.say({ priority: 'answer', render: () => 'There are two packets.' });
        session.gate.understood(turn.turn);
        this.turn = null;
      } else if (roll < 0.45) {
        const say = {
          priority: 'answer',
          render: () => ASKED_BACK,
          asksBack: true,
        } as const;
        session.speech.say(say);
        this.askedBack = true;
      } else if (roll < 0.6) {
        session.gate.understood(turn.turn, this.pick(READ_AGAIN_REASONS));
        this.turn = null;
      }
    };
    this.open();
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.random() * items.length)] as T;
  }

  between(least: number, most: number): number {
    return Math.floor(least + this.random() * (most - least + 1));
  }

  private open(): void {
    this.collect();
    this.version = 5;
    this.opened += 1;
    this.expiresAt = this.h.scheduler.now() + LIFE_MS;
    this.h.ask({
      expiresAt: this.expiresAt,
      currentTargetVersion: () => VersionSchema.parse(this.version),
    });
  }

  /** Whether words of the caller that came after the question said last are still open. */
  private wordsOpen(): boolean {
    const question = this.lines.findLastIndex((line) => line.text === READBACK);
    return this.turn !== null && this.openSince > question;
  }

  /** The platform has what the call has sent. */
  private collect(): void {
    this.h.send();
    for (const text of this.h.fresh()) {
      if (text === YES_OR_NO) {
        this.invited += 1;
        expect(this.wordsOpen(), 'a yes is asked for only where one would count').toBe(false);
      }
      const line: Line = { text, opened: this.opened, askedAt: null, heardAt: null };
      this.lines.push(line);
      this.queued.push(line);
    }
  }

  private platformPlays(): void {
    const { h } = this;
    if (this.beganAt !== null) return;
    if (this.playing === null) {
      if (this.queued.length === 0) return;
      h.scheduler.advanceBy(this.between(100, 400));
      this.collect();
      const lines = this.queued.splice(0);
      // Mostly sentence by sentence, and at times a line as one piece.
      const pieces = lines.flatMap((line) =>
        (this.random() < 0.15 ? [line.text] : sentencesOf(line.text)).map((text) => ({
          line,
          text,
        })),
      );
      this.playing = { lines, pieces };
      h.hear(SPEECH_ON);
      return;
    }
    h.scheduler.advanceBy(this.between(300, 1_500));
    const next = this.playing.pieces.shift();
    if (next !== undefined) {
      if (next.text.includes('?')) next.line.askedAt = h.scheduler.now();
      h.hear(piece(next.text));
    }
    if (this.playing.pieces.length > 0) return;
    for (const line of this.playing.lines) line.heardAt = h.scheduler.now();
    this.playing = null;
    h.hear(SPEECH_OFF);
  }

  private callerBegins(): void {
    if (this.beganAt !== null) return;
    const { h } = this;
    // Half of the callers take their time: a yes that comes very soon does not count.
    if (this.random() < 0.5) {
      h.scheduler.advanceBy(this.between(1_000, 4_000));
      this.collect();
    }
    this.beganAt = h.scheduler.now();
    // At times the platform never reports that the caller began.
    if (this.random() < 0.85) h.hear(CALLER_ON);
    if (this.playing === null && this.queued.length === 0) return;
    h.scheduler.advanceBy(this.between(0, 40));
    this.collect();
    // The caller's voice cuts off what is said, and all that was still to come.
    const next = this.playing?.pieces[0]?.text ?? '';
    if (this.playing !== null) h.hear(SPEECH_OFF, piece(next.split(' ')[0] ?? ''));
    h.hear(INTERRUPT);
    this.playing = null;
    this.queued = [];
  }

  private callerEnds(): void {
    if (this.beganAt === null) return;
    const { h, beganAt } = this;
    h.scheduler.advanceBy(this.between(0, 1_500));
    this.beganAt = null;
    if (this.random() < 0.85) h.hear(CALLER_OFF);
    const roll = this.random();
    if (roll < 0.1) return;
    const words = roll < 0.6 ? this.pick(YES) : roll < 0.65 ? 'no' : this.pick(OTHER_WORDS);
    // Words that would come later than the rule for a yes relies on do not come at all.
    if (h.scheduler.now() - beganAt > WELL_AFTER_MS + spokenForMs(words)) return;
    this.collect();
    const before = h.told.length;
    const wrong = this.whyNot(beganAt, words);
    h.hear(prompt(words));
    const told = h.told.slice(before);
    if (YES.includes(words)) this.yeses += 1;
    if (told.includes('consented')) {
      this.consents += 1;
      expect(wrong, 'nothing stood against it').toBeNull();
    } else if (told.some((what) => /^answer (?!stale|cancelled)/.test(what))) {
      const sent = this.lines.length;
      this.collect();
      expect(this.lines.length, 'the caller hears something').toBeGreaterThan(sent);
    }
  }

  /** What stands against these words sending the request, by what the caller heard; null for nothing. */
  private whyNot(beganAt: number, words: string): string | null {
    if (!YES.includes(words)) return 'no clear yes';
    const index = this.lines.findLastIndex((line) => line.text !== YES_OR_NO);
    const last = this.lines[index];
    if (last?.text !== READBACK) return 'the question was not the last thing said';
    if (last.opened !== this.opened) return 'an older question';
    if (last.heardAt === null || last.askedAt === null) return 'it was not heard to its end';
    if (beganAt < last.askedAt + GUARD_MS) return 'begun too early';
    if (this.version !== 5) return 'the target has changed';
    if (this.h.scheduler.now() >= this.expiresAt) return 'out of time';
    if (this.turn !== null && this.openSince > index) return 'earlier words are open';
    return null;
  }

  /** Everything the platform has is said, with nobody speaking over it, and a moment passes. */
  private platformPlaysOn(): void {
    if (this.beganAt !== null) return;
    do this.platformPlays();
    while (this.playing !== null || this.queued.length > 0);
    this.h.scheduler.advanceBy(this.between(0, 1_500));
  }

  /**
   * What stands against a 1 pressed now sending the request, by what the caller heard; null for
   * nothing. A key needs less than a yes: the question of the request that waits heard to its end and
   * the guard window over, the request as it was read and its time not up, and no words of the caller
   * open. Words are open from when the flow is handed them, or from when it asks something back about
   * them, until the flow reports them, or the call says the question again, or that it cannot tell
   * whether the caller hears it. A 1 that came too early ends that too, unless the flow has asked
   * something back. A question back that is said after that line, whoever has it said, leaves them
   * open again: a 1 could be meant for it.
   */
  private whyNotOne(): string | null {
    const now = this.h.scheduler.now();
    const question = this.lines.findLast((line) => line.text === READBACK);
    if (question?.opened !== this.opened) return 'the question was not said';
    if (question.heardAt === null) return 'the question was not heard to its end';
    if (now < question.heardAt + GUARD_MS) return 'inside the guard window';
    if (this.version !== 5) return 'the target has changed';
    if (now >= this.expiresAt) return 'out of time';
    const since = this.lines.slice(Math.max(0, this.openSince));
    const ended = since.findLastIndex(({ text }) => text === READBACK || text === GIVEN_UP);
    const askedBack = since.findLastIndex(({ text }) => text === ASKED_BACK);
    if (this.turn !== null && ended <= askedBack) return 'earlier words are open';
    return null;
  }

  /**
   * The caller presses 1, once the platform has all that the call has sent. It sends the request only
   * where nothing stands against that. Gives what the flow was told for the key.
   */
  private pressOne(): readonly string[] {
    const { h } = this;
    this.collect();
    const wrong = this.whyNotOne();
    const before = h.told.length;
    h.hear(keyPress('1'));
    const told = h.told.slice(before);
    // One that came to nothing answers for the words that were still open, but for a question back.
    if (!(this.askedBack && told.includes('key discarded'))) this.turn = null;
    if (told.includes('consented')) {
      this.sentByKey += 1;
      expect(wrong, 'nothing stood against that 1').toBeNull();
    }
    return told;
  }

  /** Whether the platform has nothing left to say, of all that the call has sent. */
  private quiet(): boolean {
    this.collect();
    return this.playing === null && this.queued.length === 0;
  }

  /**
   * The flow takes very long over words of the caller. Everything is said first, so that the question
   * is heard to its end where the platform plays it. The caller then says something, and the flow
   * leaves it. After the time that an answer is waited for, the call speaks again by itself: where the
   * question was heard, it sends it again. Only then does the flow answer the words, which are still
   * the caller's last, with a question back: while the platform has not begun the new reading, while
   * it says it, or once it has said it. The caller then presses 1, mostly once all is said. When that
   * one did not count, the caller at times presses it again at once, which adds nothing, and presses
   * it again once the question that was asked for it was said.
   */
  private lateQuestionBack(): void {
    const { h } = this;
    if (this.beganAt !== null) return;
    if (h.session.gate.pending() === null || this.expiresAt - h.scheduler.now() < 40_000)
      this.open();
    for (let round = 0; round < 5 && !this.quiet(); round += 1) this.platformPlaysOn();
    if (!this.quiet()) return;
    h.scheduler.advanceBy(this.between(GUARD_MS, 1_500));
    const heard = this.whyNotOne() === null;

    this.mute = true;
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(this.between(300, 1_200));
    h.hear(CALLER_OFF, prompt('how many packets are there'));
    this.mute = false;
    const open = this.turn;
    if (open === null) return;
    const since = this.lines.length;
    h.scheduler.advanceBy(ANSWER_AWAITED_MS);
    this.collect();
    const read = this.lines.slice(since).some((line) => line.text === READBACK);

    const reading = this.pick(['not begun', 'being said', 'said'] as const);
    if (reading === 'being said') this.platformPlays();
    if (reading === 'said') this.platformPlaysOn();
    const asked = open.turn.act(() => {
      h.session.speech.say({
        priority: 'answer',
        render: () => ASKED_BACK,
        asksBack: true,
      });
    });
    if (!asked) return;
    // The words are open again from here, whatever was read since they came.
    this.askedBack = true;
    this.collect();
    this.openSince = this.lines.length;
    const late = heard && read;
    if (late) this.askedBackLate += 1;

    if (this.random() < 0.2) return;
    if (this.random() < 0.85) this.platformPlaysOn();
    if (!this.pressOne().includes('key held')) return;
    if (late) this.heldAfterLate += 1;
    // That 1 found the question heard, and did not count because of the words alone: the question is
    // asked again, and another key before that is sent changes nothing.
    const next = h.session.gate.pending();
    expect(next?.state).toBe('reading');
    if (this.random() < 0.5) {
      const before = h.told.length;
      h.hear(keyPress(this.pick(['1', '1', '7', '3', '#'] as const)));
      expect(h.told.slice(before), 'another key at once').toEqual(['key discarded']);
      expect(h.session.gate.pending()).toEqual(next);
    }
    const from = this.lines.length;
    this.collect();
    expect(this.lines.slice(from).map(({ text }) => text)).toEqual([NOT_COUNTED, READBACK]);
    this.platformPlaysOn();
    h.scheduler.advanceBy(GUARD_MS);
    this.collect();
    // The platform said all of it with nobody speaking, and reported all that it said: no report was
    // lost that the call would need. So the 1 sends the request exactly when nothing stands against
    // it, and one that comes to nothing with nothing against it is a failure.
    const wrong = this.whyNotOne();
    const again = this.pressOne();
    expect(again, 'nothing holds it any more').not.toContain('key held');
    expect(again.includes('consented'), `the 1 after that reading: ${wrong ?? 'it counts'}`).toBe(
      wrong === null,
    );
    if (wrong === null) this.countsAfterHeld += 1;
    else this.stoppedAfterHeld += 1;
    if (late && again.includes('consented')) this.sentAfterHeld += 1;
  }

  /**
   * The flow asks something back about words of the caller at once. Mostly before the platform has
   * said that question back, the caller presses 7, or says a yes of which nothing shows when it
   * began, and in that same moment the platform reports an error, before the reading for the key or
   * the yes is sent. The question back is then said again, as the line sent last, and the reading
   * must come after it: with the question back as the last thing said, a 1 would be taken for the
   * request that waits. Everything is then said, and the caller presses 1.
   */
  private errorAfterQuestionBack(): void {
    const { h } = this;
    if (this.beganAt !== null) return;
    if (h.session.gate.pending() === null || this.expiresAt - h.scheduler.now() < 40_000)
      this.open();
    for (let round = 0; round < 5 && !this.quiet(); round += 1) this.platformPlaysOn();
    if (!this.quiet()) return;
    h.scheduler.advanceBy(this.between(GUARD_MS, 1_500));

    this.mute = true;
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(this.between(300, 1_200));
    h.hear(CALLER_OFF, prompt('how many packets are there'));
    this.mute = false;
    const open = this.turn;
    if (open === null) return;
    const asked = open.turn.act(() => {
      h.session.speech.say({ priority: 'answer', render: () => ASKED_BACK, asksBack: true });
    });
    if (!asked) return;
    this.askedBack = true;
    this.collect();
    if (this.random() < 0.25) this.platformPlaysOn();

    this.collect();
    const from = this.lines.length;
    const before = h.told.length;
    h.hear(this.random() < 0.5 ? keyPress('7') : prompt('yes'));
    h.hear(PLATFORM_ERROR);
    expect(h.told.slice(before), 'neither sends the request').not.toContain('consented');
    this.collect();
    const sent = this.lines.slice(from).map(({ text }) => text);
    const again = sent.lastIndexOf(ASKED_BACK);
    const reading = sent.lastIndexOf(READBACK);
    if (again !== -1 && reading !== -1) {
      this.askedBackAgainWithReading += 1;
      expect(again, 'the question back comes again before the reading').toBeLessThan(reading);
    }

    this.platformPlaysOn();
    if (!this.pressOne().includes('consented')) return;
    if (again !== -1 && reading !== -1) this.sentAfterBoth += 1;
  }

  step(): void {
    const { h } = this;
    const before = h.told.length;
    const roll = this.random();
    if (roll < 0.15) this.platformPlaysOn();
    else if (roll < 0.45) this.platformPlays();
    else if (roll < 0.57) this.callerBegins();
    else if (roll < 0.78) this.callerEnds();
    else if (roll < 0.88) h.scheduler.advanceBy(this.between(50, 6_000));
    else if (roll < 0.91) {
      h.session.speech.say({
        priority: this.pick(['alert', 'answer', 'outcome', 'safety'] as const),
        render: () => 'Tea was scanned.',
      });
    } else if (roll < 0.94 && this.turn !== null) {
      const { turn } = this.turn;
      // Of a turn that something has ended the gate takes no report: its words stay open.
      const taken = turn.isCurrent();
      h.session.gate.understood(turn, this.pick([undefined, ...READ_AGAIN_REASONS]));
      if (taken) this.turn = null;
    } else if (roll < 0.95) this.version = 6;
    else if (roll < 0.96) h.hear(PLATFORM_ERROR);
    else if (roll < 0.98) {
      const key = this.pick(this.withOne ? (['7', '3', '1', '1'] as const) : (['7', '3'] as const));
      if (key === '1') {
        this.pressOne();
        return void this.next();
      }
      h.hear(keyPress(key));
      // At times with an error of the platform in that moment, before what the key brought is sent.
      if (this.withErrors && this.random() < 0.3) h.hear(PLATFORM_ERROR);
    } else if (this.withErrors && this.random() < 0.6) {
      this.errorAfterQuestionBack();
      return void this.next();
    } else if (this.withOne) {
      this.lateQuestionBack();
      return void this.next();
    }
    if (roll >= 0.57 && roll < 0.78) return void this.next();
    expect(h.told.slice(before), 'only words and a 1 consent').not.toContain('consented');
    this.next();
  }

  private next(): void {
    this.collect();
    if (this.h.session.gate.pending() === null && this.random() < 0.7) this.open();
  }
}

describe('[T06] whole calls at random', () => {
  it('[T06] a request goes out only for a clear yes that the caller began once the question was over and the guard window after it, with the whole message heard and nothing said since; every other yes is answered', () => {
    let consents = 0;
    let invited = 0;
    const answers = new Set<string>();
    for (let seed = 1; seed <= 150; seed += 1) {
      const play = new Play(eventTracker, seed);
      for (let step = 0; step < 250; step += 1) play.step();
      consents += play.consents;
      invited += play.invited;
      for (const what of play.h.told) if (what.startsWith('answer ')) answers.add(what.slice(7));
    }
    expect(consents, 'it counted at times').toBeGreaterThan(30);
    expect(invited, 'and was asked for at times').toBeGreaterThan(30);
    const every = GATE_ANSWER_RESULTS.filter((it) => it !== 'not-pending' && it !== 'unclear');
    expect([...answers].sort(), 'and fell short of each thing at others').toEqual(
      [...every].sort(),
    );
  });

  it('[T06] where the caller presses 1 as well, a 1 sends the request only once the question was heard to its end and the guard window, with no words open; a 1 after a question back that came only once a silence had the question sent again sends nothing and has it asked again, and a 1 after that reading sends the request', () => {
    let sentByKey = 0;
    let askedBackLate = 0;
    let heldAfterLate = 0;
    let sentAfterHeld = 0;
    let countsAfterHeld = 0;
    let stoppedAfterHeld = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const play = new Play(eventTracker, 7_000 + seed, true);
      for (let step = 0; step < 250; step += 1) play.step();
      sentByKey += play.sentByKey;
      askedBackLate += play.askedBackLate;
      heldAfterLate += play.heldAfterLate;
      sentAfterHeld += play.sentAfterHeld;
      countsAfterHeld += play.countsAfterHeld;
      stoppedAfterHeld += play.stoppedAfterHeld;
    }
    expect(sentByKey, 'a 1 sent the request at times').toBeGreaterThan(100);
    expect(askedBackLate, 'the question back came after such a reading').toBeGreaterThan(200);
    expect(heldAfterLate, 'and a 1 after it did not count').toBeGreaterThan(100);
    expect(sentAfterHeld, 'and one after the new reading did').toBeGreaterThan(100);
    expect(countsAfterHeld, 'nothing stood against that one, so it had to').toBeGreaterThan(150);
    expect(stoppedAfterHeld, 'and at times something did, so it could not').toBeGreaterThan(0);
  });

  it('[T06] where the platform reports an error in the moment of a key or of a yes, a question back that is said again comes before the reading which that brought, and a 1 sends the request only with no words open', () => {
    let sentByKey = 0;
    let askedBackAgainWithReading = 0;
    let sentAfterBoth = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const play = new Play(eventTracker, 9_000 + seed, true, true);
      for (let step = 0; step < 250; step += 1) play.step();
      sentByKey += play.sentByKey;
      askedBackAgainWithReading += play.askedBackAgainWithReading;
      sentAfterBoth += play.sentAfterBoth;
    }
    expect(sentByKey, 'a 1 sent the request at times').toBeGreaterThan(150);
    expect(
      askedBackAgainWithReading,
      'a question back was said again together with a reading',
    ).toBeGreaterThan(130);
    expect(sentAfterBoth, 'and a 1 after the two sent the request').toBeGreaterThan(100);
  });

  it('[T06] with the tracker that a call has by default nothing the caller says ever sends anything', () => {
    const failClosed = TRACKERS[0]?.track ?? eventTracker;
    for (let seed = 1; seed <= 60; seed += 1) {
      const play = new Play(failClosed, seed);
      for (let step = 0; step < 250; step += 1) play.step();
      expect(play.yeses).toBeGreaterThan(0);
      expect(play.h.told).not.toContain('consented');
    }
  });
});
