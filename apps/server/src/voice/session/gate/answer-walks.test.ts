import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import { createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  READ_AGAIN_REASONS,
  type InterruptionSignal,
  type PlaybackAnswer,
  type Turn,
  type UtteranceId,
} from '../types.js';
import {
  CHANGED,
  GUARD_MS,
  LIFE_MS,
  QUESTION,
  QUIET_MS,
  SUBJECTS,
  VERSION,
  gateHarness,
  type GateHarness,
  type Subject,
} from './test-support.js';

/*
 * The consent gate in long random runs of everything that can happen to it (docs/TEST_PLAN.md, T06).
 * What a consent needs is worked out here from what the caller heard and when the caller spoke. Only
 * which reading the gate waits on is taken from the gate, to tell a replay after an interruption from
 * other readings and a reading that was cut off from one that was heard. Both only add reasons why a
 * 1 must not count, so neither can hide a consent that was wrong.
 *
 * Among the things that happen: the call takes so long over words of the caller that the question is
 * read again in the silence, and only then asks something back about them. A 1 after that question
 * back must send and withdraw nothing and have the question asked again, and only a 1 after that new
 * reading counts. With a tracker that vouches for a finish, and a question that it was never in doubt
 * about, every 1 is judged one way or the other: where nothing stands against it, it has to count.
 */

/** Even numbers from 0 up to 1 for a seed, the same on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const WAITS = [0, 1, GUARD_MS - 1, GUARD_MS, GUARD_MS + 1, 1_000, QUIET_MS, 5_000];
const REPORTS = [
  'finished',
  'finished',
  'finished',
  'unknown',
  'interrupted',
  'not-finished',
] as const;

/** One run: the gate, and what the test knows of the call by itself. */
class Walk {
  readonly h: GateHarness;
  readonly random: () => number;
  /** When the tracker first reported each line finished, and what it answers for it now. */
  readonly finishedAt = new Map<UtteranceId, number>();
  readonly answers = new Map<UtteranceId, PlaybackAnswer>();
  /** The lines the tracker has ever answered anything else for: a finish of theirs can be a later one. */
  readonly doubted = new Set<UtteranceId | null>();
  /** How many lines had been said when the pending confirmation was opened. */
  openedAfter = 0;
  /**
   * The caller's words that nobody has said are worked out, with how many lines were said then; or,
   * once the call has asked something back about them, how many were said with that question.
   * `late` when the question back came only after a silence had the question read again for them.
   * `confirmation` is the one that was pending then: they are open for that one alone.
   */
  open: {
    readonly turn: Turn;
    readonly after: number;
    readonly askedBack: boolean;
    readonly late: boolean;
    readonly confirmation: string | null;
  } | null = null;
  /**
   * The readings that came by themselves once the caller was quiet after an interruption: they are
   * the same question over again, and leave the words that are open as they are.
   */
  readonly replays = new Set<UtteranceId>();
  /**
   * How many lines had been said when the caller last cut off a reading that did not count yet, or
   * one that still waited to be said: no question said before that can count any more.
   */
  cutAt = 0;
  lastTurn: Turn | null = null;
  /** How often the call asked for a yes or a no in a silence. */
  invited = 0;
  /** How often a yes met everything that one needs, and counted. */
  counted = 0;
  /** On how many occasions a silence that found the question heard, and later words still open, read it again. */
  readForOpenWords = 0;
  /**
   * When a silence last read the question of the pending confirmation again because a yes could not
   * count, as far as this test is certain of it; null before the first.
   */
  readInSilenceAt: number | null = null;
  /** On how many occasions such a silence said nothing, the caller having given no sign since that reading. */
  keptQuiet = 0;
  /** The turn whose open words a silence last had the question read again for. */
  readFor: Turn | null = null;
  /** How often the call asked something back about words for which a silence had read the question. */
  askedBackLate = 0;
  /** How often a 1 after such a question back found the question heard to its end, and did not count. */
  heldAfterLate = 0;
  /** How often that 1 came after one that was pressed too early, while the question back was open. */
  heldAfterEarly = 0;
  /** Whether the latest 1 came too early while a question back was open. */
  earlyOne = false;
  /** How often the next key after a held 1 was a 1 for the question read again, and counted. */
  countedAfterHeld = 0;
  /** From a held 1 until the next key: the confirmation that it was pressed for. */
  heldFor: string | null = null;
  /** How often a 1 counted that came after words or a question back which a new reading had ended. */
  countedAfterReading = 0;
  /** How often a 1 was held though the question had been heard since: that reading was a replay. */
  heldAfterReplay = 0;

  constructor(
    subject: Subject,
    seed: number,
    readonly failClosed: boolean,
  ) {
    this.random = seeded(seed);
    this.h = gateHarness(subject, failClosed ? { tracker: createFailClosedPlaybackTracker() } : {});
    this.begin();
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.random() * items.length)] as T;
  }

  /** Time passes. The only reading that can come of that is a replay after an interruption. */
  pass(ms: number): void {
    const { gate, scheduler } = this.h;
    const before = gate.pending()?.utteranceId ?? null;
    scheduler.advanceBy(ms);
    const after = gate.pending()?.utteranceId ?? null;
    if (after !== null && after !== before) this.replays.add(after);
  }

  begin(): void {
    // Whatever was queued before is said first, so that every later question is this one's.
    this.h.fresh();
    this.h.begin();
    this.openedAfter = this.h.said.length;
    this.readInSilenceAt = null;
  }

  /** The tracker says something of a line of the call, mostly of the latest question. */
  report(): void {
    const { said } = this.h;
    const questions = said.filter((line) => line.text === QUESTION[this.h.subject]);
    const line = this.random() < 0.8 ? questions.at(-1) : said.at(-1);
    if (line === undefined) return;
    const answer = this.pick(REPORTS);
    if (answer !== 'finished') this.doubted.add(line.id);
    else if (!this.finishedAt.has(line.id)) {
      this.finishedAt.set(line.id, this.h.scheduler.now());
    }
    this.answers.set(line.id, answer);
    if (this.random() < 0.8 || answer === 'finished') this.h.report(answer, line.id);
    else this.h.know(answer, line.id);
  }

  /** What waits is said, and the question in flight is heard to its end, with the guard window. */
  hear(): void {
    this.h.fresh();
    const id = this.h.gate.pending()?.utteranceId ?? null;
    if (id === null) return;
    if (!this.finishedAt.has(id)) this.finishedAt.set(id, this.h.scheduler.now());
    this.answers.set(id, 'finished');
    this.h.report('finished', id);
    this.pass(GUARD_MS);
  }

  /** The confirmation that is pending now. */
  confirmation(): string | null {
    return this.h.gate.pending()?.id ?? null;
  }

  /** The caller speaks. That takes nothing from a question that was heard, with none read since. */
  interrupted(signal: InterruptionSignal): void {
    const { gate, said } = this.h;
    const why = this.whyNotOne();
    const heard = why === null || why === 'changed' || why === 'other words are open';
    const last = said[this.questionAt()]?.id;
    if (!heard || gate.pending()?.utteranceId !== last) this.cutAt = said.length;
    gate.interrupted(signal);
  }

  words(): void {
    const turn = this.h.turn();
    this.lastTurn = turn;
    this.interrupted('utteranceEnded');
    this.h.gate.heard(turn);
    this.open = {
      turn,
      after: this.h.said.length,
      askedBack: false,
      late: false,
      confirmation: this.confirmation(),
    };
  }

  understood(): void {
    const { open } = this;
    if (open === null) return;
    if (this.random() < 0.5) this.h.gate.understood(open.turn);
    else this.h.gate.understood(open.turn, this.pick(READ_AGAIN_REASONS));
    if (open.turn.isCurrent()) this.open = null;
  }

  /**
   * The call answers the words of the turn that is still current with a question of its own, as a
   * call flow does through the session: the gate is told, and then the question back is said, after
   * whatever waited to be said. From there on those words are open again, whatever was read since
   * they came.
   */
  askBack(): void {
    const { h } = this;
    const turn = this.lastTurn;
    if (turn === null || !turn.isCurrent()) return;
    const waits = h.gate.pending() !== null;
    h.gate.askedBack(turn);
    // Any line stands for the question back here: the gate never sees its words.
    h.sayOther();
    if (!waits) return;
    const late = this.readFor === turn;
    if (late) this.askedBackLate += 1;
    this.open = {
      turn,
      after: h.said.length,
      askedBack: true,
      late,
      confirmation: this.confirmation(),
    };
  }

  /** The place of the question that was said last, among the lines said. */
  questionAt(): number {
    return this.h.said.findLastIndex((line) => line.text === QUESTION[this.h.subject]);
  }

  /** Whether words of the caller that nobody has worked out came after the question was last said. */
  wordsOpen(): boolean {
    return this.open !== null && this.open.after > this.questionAt();
  }

  /**
   * Why a yes that the caller began at this moment must not count, or null: in the words the caller
   * would use, from what was said, what was heard of it and when.
   */
  whyNot(beganAt: number): string | null {
    const { h } = this;
    const at = h.scheduler.now();
    const index = this.questionAt();
    const question = h.said[index];
    if (question === undefined || index < this.openedAfter) return 'the question was not said';
    if (this.answers.get(question.id) !== 'finished') return 'not known to have been heard';
    const finishedAt = this.finishedAt.get(question.id) ?? at;
    if (at < finishedAt + GUARD_MS) return 'inside the guard window';
    if (beganAt < finishedAt + GUARD_MS) return 'began before';
    const since = h.said.slice(index + 1);
    if (since.some((line) => line.text !== sessionPrompts.yesOrNo())) return 'not said last';
    if (h.version === CHANGED) return 'changed';
    if (this.wordsOpen()) return 'other words are open';
    return null;
  }

  /**
   * Why a 1 pressed now must not count, or null. A key needs less than a yes: the question heard to
   * its end and the guard window over, the request as it was read, and no words of the caller open.
   * Words are open from when they come, or from when the call asks something back about them, until
   * somebody says that they are worked out, or the caller hears the question again, but for a replay
   * after an interruption, or that it cannot be told whether the question was heard. A 1 that comes
   * to nothing ends that too, unless the call has asked something back.
   */
  whyNotOne(): string | null {
    const { h } = this;
    const at = h.scheduler.now();
    const index = this.questionAt();
    const question = h.said[index];
    if (question === undefined || index < this.openedAfter) return 'the question was not said';
    if (index < this.cutAt) return 'cut off before it could count';
    if (this.answers.get(question.id) !== 'finished') return 'not known to have been heard';
    const finishedAt = this.finishedAt.get(question.id) ?? at;
    if (at < finishedAt + GUARD_MS) return 'inside the guard window';
    if (h.version === CHANGED) return 'changed';
    const { open } = this;
    if (open === null || open.confirmation !== this.confirmation()) return null;
    const ended = h.said
      .slice(open.after)
      .some(
        ({ id, text }) =>
          text === sessionPrompts.stillUncertain(h.subject) ||
          (text === QUESTION[h.subject] && !this.replays.has(id)),
      );
    return ended ? null : 'other words are open';
  }

  /**
   * The caller presses a key. Before a 1, everything that waits is said, as on a call. A 1 sends or
   * withdraws where nothing stands against it, and only there. One after words that are still open
   * does neither, and where the question was heard to its end the caller hears that, and the question
   * again: a second press before that adds nothing. Two cases are only checked for a consent that
   * must not be: a tracker that never vouches for a finish, with which no 1 counts, whatever was
   * heard, and a question that the tracker was ever in doubt about.
   */
  press(key: DtmfKey): void {
    const { h } = this;
    if (key !== '1') {
      h.gate.key(key);
      this.heldFor = null;
      return;
    }
    h.fresh();
    const before = h.gate.pending();
    const over = h.over.length;
    const why = this.whyNotOne();
    const { open } = this;
    const afterHeld = before !== null && this.heldFor === before.id;
    this.heldFor = null;
    const result = h.gate.key('1');
    // One that came to nothing answers for the words that were still open, but for a question back.
    const early = result === 'discarded' && open?.askedBack === true;
    if (!early) this.open = null;
    const afterEarly = this.earlyOne;
    this.earlyOne = early;
    const ended = h.over.slice(over);
    if (result === 'consented') {
      expect(why, 'nothing stood against that 1').toBeNull();
      expect(ended).toEqual(['consented']);
    } else {
      expect(ended, 'no consent that the gate did not report').not.toContain('consented');
    }
    // A question that the tracker was ever in doubt about may have been heard later than is known here.
    const question = h.said[this.questionAt()]?.id ?? null;
    if (before === null || this.failClosed || this.doubted.has(question)) return;
    // Whatever state the gate says it is in: a question that was heard and did not arm it is a fault.
    if (why === null) {
      expect(result, 'nothing stood against that 1, and it counts').toBe('consented');
      if (afterHeld) this.countedAfterHeld += 1;
      if (open !== null) this.countedAfterReading += 1;
    } else if (why === 'other words are open') {
      if (open !== null && open.after <= this.questionAt()) this.heldAfterReplay += 1;
      expect(result, 'a 1 after words that are open').toBe('held');
      expect(ended, 'and nothing is over').toEqual([]);
      const asked = h.current();
      expect(asked, 'the question is asked again').toEqual({
        ...before,
        state: 'reading',
        utteranceId: asked.utteranceId,
      });
      expect(asked.utteranceId).not.toBe(before.utteranceId);
      if (this.random() < 0.5) {
        expect(h.gate.key('1'), 'another press at once').toBe('discarded');
        expect(h.current()).toEqual(asked);
      }
      expect(h.fresh()).toEqual([sessionPrompts.answerNotCounted(h.subject), QUESTION[h.subject]]);
      if (afterEarly) this.heldAfterEarly += 1;
      if (open?.late === true) this.heldAfterLate += 1;
      this.heldFor = before.id;
    }
  }

  /** The caller says yes, having begun some time ago. */
  yes(): void {
    const { h } = this;
    const beganAt = h.scheduler.now() - this.pick([0, 0, 1, 500, 2_000]);
    const before = h.gate.pending();
    const over = h.over.length;
    const why = this.whyNot(beganAt);
    const result = h.reply('yes', {
      began: (moment) => (beganAt >= moment ? 'after' : 'early'),
    });
    const ended = h.over.slice(over);
    const heardOnce = !this.doubted.has(before?.utteranceId ?? null);
    if (why === null && this.open === null && before?.state === 'armed' && heardOnce) {
      expect(result, 'nothing stood against it, and it counts').toBe('consented');
      this.counted += 1;
    }
    if (result === 'consented') {
      expect(why, 'nothing stood against it').toBeNull();
      expect(before?.state).toBe('armed');
      expect(ended).toEqual(['consented']);
    } else if (result === 'stale') {
      expect(ended).toEqual(['targetChanged']);
    } else if (result === 'not-pending') {
      expect(before === null || h.scheduler.now() >= before.expiresAt).toBe(true);
    } else {
      expect(ended, 'nothing is over').toEqual([]);
      expect(h.gate.pending()?.state, 'the question is asked again').toBe('reading');
      expect(h.fresh().length, 'the caller hears something').toBeGreaterThan(0);
    }
  }

  /**
   * Nobody has spoken for a while. When the call then asks for a yes or a no, a yes said at once has to
   * count: it is never asked for while something would keep it from counting. True when the caller did
   * answer.
   *
   * Where the question was heard and a yes could not count, since something else was said after it or
   * words of the caller are still open, the question itself is read again, and nothing else is said:
   * once, until the caller gives a sign. So the caller's last sign is at times one from before the
   * last such reading, or none at all, and then nothing may be said.
   */
  silence(withYes: boolean): boolean {
    const { h } = this;
    h.fresh();
    const now = h.scheduler.now();
    const heard = h.gate.pending()?.state === 'armed';
    const why = this.whyNot(now);
    const open = this.wordsOpen();
    const read = this.readInSilenceAt;
    const stale = read !== null && this.random() < 0.4;
    const callerAt = stale ? this.pick([read - 1, read - 5_000, null]) : now;
    h.silent({ callerAt, wordless: this.random() < 0.5 });
    const said = h.fresh();
    if (
      heard &&
      (why === 'not said last' || why === 'other words are open' || (why === 'changed' && open))
    ) {
      if (stale) {
        expect(said, 'read once, until the caller gives a sign').toEqual([]);
        this.keptQuiet += 1;
        return false;
      }
      expect(said, 'the question itself, and no line before it').toEqual([QUESTION[h.subject]]);
      this.readInSilenceAt = now;
      if (open) this.readFor = this.open?.turn ?? null;
      if (why === 'other words are open') this.readForOpenWords += 1;
      return false;
    }
    if (!said.includes(sessionPrompts.yesOrNo())) return false;
    this.invited += 1;
    expect(why === null || why === 'changed', 'asked for only where a yes would count').toBe(true);
    if (!withYes || this.random() < 0.5) return false;
    expect(h.reply('yes'), 'the yes that was asked for').toBe(
      h.version === CHANGED ? 'stale' : 'consented',
    );
    return true;
  }

  /**
   * The call takes very long over words of the caller. It falls silent meanwhile, which has the
   * question read again where it had been heard; and only then does it answer the words, with a
   * question of its own. That reading still waits to be said by then, was said, or was heard to its
   * end. The caller then presses 1, at times twice or three times, with or without hearing what is
   * said for it. True when a key was pressed.
   */
  lateQuestionBack(withKeys: boolean): boolean {
    const { h } = this;
    if (this.random() < 0.8) this.hear();
    this.words();
    this.pass(this.pick([0, 1_000, 5_000]));
    this.silence(false);
    const reading = this.pick(['waits', 'said', 'heard'] as const);
    if (reading === 'said') h.fresh();
    if (reading === 'heard') this.hear();
    this.askBack();
    if (!withKeys || this.random() < 0.25) return false;
    if (this.random() < 0.3) {
      this.readOnceMore();
      return true;
    }
    if (this.random() < 0.8) this.hear();
    this.press('1');
    for (let more = 0; more < 2 && h.gate.pending() !== null && this.random() < 0.7; more += 1) {
      if (this.random() < 0.7) this.hear();
      this.press('1');
    }
    return true;
  }

  /**
   * The question of the confirmation is read once more after a question back, at times with a 1 before
   * that which comes too early, and is heard to its end; then the caller presses 1. A 7 has it read
   * as a new question, and that 1 counts. A replay after the caller cut the reading off is the same
   * question over again: that 1 may still be meant for the question back, and is held.
   */
  readOnceMore(): void {
    this.h.fresh();
    if (this.random() < 0.5) this.press('1');
    if (this.random() < 0.5) {
      this.hear();
      this.press('7');
    } else {
      this.interrupted('utteranceEnded');
      this.pass(QUIET_MS);
    }
    this.hear();
    this.press('1');
  }

  step(withKeys: boolean, withYes = true): void {
    const { h } = this;
    const over = h.over.length;
    const roll = this.random();
    let answer = false;
    if (roll < 0.18) {
      this.yes();
      answer = true;
    } else if (roll < 0.36) this.report();
    else if (roll < 0.5) h.fresh();
    else if (roll < 0.52) answer = this.lateQuestionBack(withKeys);
    else if (roll < 0.68) this.pass(this.pick(WAITS));
    else if (roll < 0.74) {
      this.words();
      // At times nobody works them out, and the call falls silent.
      if (this.random() < 0.3) answer = this.silence(withYes);
    } else if (roll < 0.82) this.understood();
    else if (roll < 0.85) this.interrupted(this.pick(['speaking', 'utteranceEnded']));
    else if (roll < 0.88) h.sayOther();
    else if (roll < 0.93) answer = this.silence(withYes);
    else if (roll < 0.94) h.version = CHANGED;
    else if (roll < 0.95) h.reply('no');
    else if (roll < 0.96) h.reply('unclear');
    else if (roll < 0.98) this.hear();
    else if (withKeys) {
      this.press(this.pick(DTMF_KEYS));
      answer = true;
    }
    if (!answer)
      expect(h.over.slice(over), 'no consent without an answer').not.toContain('consented');
    if (h.gate.pending() === null && this.random() < 0.8) {
      h.version = VERSION;
      this.begin();
    }
  }
}

describe('[T06] the gate in long random runs', () => {
  it('[T06] a yes sends or withdraws only when the caller began it after the question was heard to its end and the guard window, with nothing else said or open since; every other yes is answered; and a yes that the call asks for in a silence counts', () => {
    let consents = 0;
    let steps = 0;
    let invited = 0;
    let counted = 0;
    let readForOpenWords = 0;
    let keptQuiet = 0;
    for (const subject of SUBJECTS) {
      for (let seed = 1; seed <= 200; seed += 1) {
        const walk = new Walk(subject, seed, false);
        for (let step = 0; step < 300; step += 1) walk.step(seed % 2 === 0);
        consents += walk.h.over.filter((kind) => kind === 'consented').length;
        steps += 300;
        invited += walk.invited;
        counted += walk.counted;
        readForOpenWords += walk.readForOpenWords;
        keptQuiet += walk.keptQuiet;
        expect(walk.h.errors).toEqual([]);
      }
    }
    expect(steps).toBe(120_000);
    expect(consents, 'the runs do get to consents').toBeGreaterThan(400);
    expect(counted, 'to yeses that met everything, and counted').toBeGreaterThan(50);
    expect(invited, 'to a yes or a no asked for').toBeGreaterThan(200);
    expect(readForOpenWords, 'to a silence with words still open').toBeGreaterThan(50);
    expect(keptQuiet, 'and to one that says nothing, with no sign since the last').toBeGreaterThan(
      50,
    );
  });

  it('[T06] a 1 sends or withdraws only once the question was heard to its end and the guard window, with no words of the caller open; a 1 after a question back that came only once a silence had the question read again has it asked again, also after one that came too early, and a 1 after that reading counts', () => {
    let askedBackLate = 0;
    let heldAfterLate = 0;
    let heldAfterEarly = 0;
    let countedAfterHeld = 0;
    let countedAfterReading = 0;
    let heldAfterReplay = 0;
    for (const subject of SUBJECTS) {
      for (let seed = 1_001; seed <= 1_100; seed += 1) {
        const walk = new Walk(subject, seed, false);
        for (let step = 0; step < 300; step += 1) walk.step(true);
        askedBackLate += walk.askedBackLate;
        heldAfterLate += walk.heldAfterLate;
        heldAfterEarly += walk.heldAfterEarly;
        countedAfterHeld += walk.countedAfterHeld;
        countedAfterReading += walk.countedAfterReading;
        heldAfterReplay += walk.heldAfterReplay;
        expect(walk.h.errors).toEqual([]);
      }
    }
    expect(askedBackLate, 'the runs get to such questions back').toBeGreaterThan(200);
    expect(heldAfterLate, 'to a 1 after one, with the question heard').toBeGreaterThan(100);
    expect(heldAfterEarly, 'to one after a 1 that came too early').toBeGreaterThan(10);
    expect(countedAfterHeld, 'to the 1 after the new reading').toBeGreaterThan(50);
    expect(
      countedAfterReading,
      'to one after a reading that a 7 or a silence asked for',
    ).toBeGreaterThan(50);
    expect(heldAfterReplay, 'and to one after a mere replay').toBeGreaterThan(20);
  });

  it('[T06] speech without a clear yes never sends or withdraws, however often the question was heard', () => {
    let armed = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const walk = new Walk(seed % 2 === 0 ? 'draft' : 'withdrawal', seed, false);
      walk.yes = () => {
        if (walk.h.gate.pending()?.state === 'armed') armed += 1;
        walk.h.reply('unclear');
      };
      for (let step = 0; step < 300; step += 1) walk.step(false, false);
      expect(walk.h.over).not.toContain('consented');
    }
    expect(armed, 'the question was heard often').toBeGreaterThan(50);
  });

  it('[T06] with the tracker that never reports a finish, nothing the caller says or presses ever sends or withdraws', () => {
    for (const subject of SUBJECTS) {
      for (let seed = 1; seed <= 60; seed += 1) {
        const walk = new Walk(subject, seed, true);
        for (let step = 0; step < 300; step += 1) walk.step(true);
        expect(walk.h.over).not.toContain('consented');
        walk.h.scheduler.advanceBy(LIFE_MS);
        expect(walk.h.gate.pending(), 'and the last question runs out').toBeNull();
      }
    }
  });
});
