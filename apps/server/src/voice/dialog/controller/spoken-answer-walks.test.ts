import { describe, expect, it } from 'vitest';

import {
  createFailClosedPlaybackTracker,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
} from '../../session/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  keyPress,
  piece,
  prompt,
  type Wire,
} from '../../session/playback/test-support.js';
import { ANSWER_AWAITED_MS } from '../../session/call/silence.js';
import type { Resolution } from '../types.js';
import type { ConversationParts } from './index.js';
import { JUST_ANSWERED_MS } from './just-answered.js';
import {
  BREAD,
  COFFEE,
  RICE,
  draftRemoval,
  lineOf,
  offerWithdrawal,
  sendRemoval,
} from './key-lines-support.js';
import { GUARD_MS, soloCall, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * Whole calls at random (docs/FEATURES.md, F05; docs/TEST_PLAN.md, T06): a caller who says and presses
 * all kinds of things at any time, a cashier who scans, changes and decides, and a bill that cannot
 * always be checked. The resolver, the fake model, the draft dialog and the request service are all in
 * it. What was said, what of it was heard and when the caller spoke is known here from the test's own
 * steps, and is what every request sent or withdrawn is held against.
 *
 * On some of these calls the model at times takes so long over words of the caller that the question
 * is read again in the silence, and answers only then, with a question back (`asksBackLate`). The
 * first 1 after that question must send and withdraw nothing, and neither must another one before the
 * question of the request has been heard again.
 */

const YES_OR_NO = 'Please say yes or no.';
/** Words that the model takes very long over, on the calls where it can, and what it asks back. */
const LATE = 'I want fewer of those.';
const HOW_MANY = 'How many should remain?';
/** What is said for a 1 which came while words of the caller were still open: then the question. */
const ONE_HELD: readonly string[] = [
  'Nothing was sent yet. Let me ask again.',
  'Your request was not withdrawn yet. Let me ask again.',
];
/** How the line begins that is said in place of a reading while the bill cannot be checked. */
const NO_READING = 'I cannot check the bill right now, so I cannot read your request back.';
/**
 * A question that waits for its answer, as it is read, and the one sentence after it on how to answer:
 * in words, with the keys, or for them alone.
 */
const QUESTION =
  /(?:Ask the cashier [^?]*\?(?: Please say yes to send it, or no to cancel it\.| Say yes or no, or press 1 for yes, 2 for no\.| Press 1 for yes, 2 for no\.)|^Do you want to withdraw [^?]*\?(?: Please say yes to withdraw it, or no to keep it\.| Say yes or no, or press 1 for yes, 2 for no\.| Press 1 for yes, 2 for no\.))$/u;
/** Read for the keys alone, as while speech is paused, it is a question that no yes can settle. */
const FOR_KEYS_ALONE = /\? Press 1 for yes, 2 for no\.$/u;
/** What the caller hears of a question that a no or a 2 cancelled. */
const CANCELLED =
  /^(?:Request cancelled\. Nothing was sent\.|Your request for [^.]* was cancelled\. Nothing was sent\.|Your request was not withdrawn(?: and is still open\.|\. Press 6 for its status\.))$/u;
const STILL_OPEN = 'is still open';

const YES = ['Yes.', 'Yes, please.', 'Yeah.', 'Go ahead.'] as const;
const NO = ['No.', 'No, thank you.'] as const;
const STATUS = 'How is my request doing?';
const SLOW = 'What does all of it come to?';
/** Each is read back, as a request to the cashier. */
const CHANGES = ['Remove the coffee.', 'Remove the bread.', 'Make the coffee one.'] as const;
/** None of these is a clear yes or no, whatever waits. */
const OTHER_WORDS = [
  ...CHANGES,
  'What is the total?',
  'How much is the rice?',
  'I want fewer.',
  'One.',
  'Yes, but make it one.',
  'Yes?',
  'Okay.',
  'Yes, send it to the cashier.',
  'Which keys can I press?',
  'Say that again.',
  'What can I say?',
  'Tell me a story about a fox.',
  'Tell me when an item is scanned twice.',
  STATUS,
  SLOW,
] as const;

/** Every key but the one that is a yes. */
const OTHER_KEYS = ['0', '2', '3', '4', '5', '6', '7', '8', '9', '#', '*'] as const;

/**
 * How long the caller waits before speaking, and how long the words take. After the first five of
 * these waits a yes mostly comes too soon to count.
 */
const BEFORE_MS = [0, 1, GUARD_MS, 1_000, 2_000, 3_000, 3_000, 3_500, 3_500, 6_000] as const;
const SPEAKING_MS = [60, 500, 900, 1_500] as const;
/**
 * A yes comes at least so long after the question and its guard window, and so much longer for each
 * of its words. Other words of the caller before it make up for nothing.
 */
const WORDS_LATE_MS = 2_520;
const FOR_EACH_WORD_MS = 600;
/** Within so long of the caller's words, with nobody saying more, the call has said something. */
const ANSWERED_WITHIN_MS = 3_000;
/** How much of the last line was heard when the caller says no once more: mostly nothing at all. */
const HEARD = ['unheard', 'unheard', 'unheard', 'unheard', 'in part', 'all'] as const;

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

type Track = (scripted: ScriptedPlaybackTracker) => PlaybackTracker;

interface Kind {
  /** Whether the caller also says yes and presses 1. */
  readonly consents: boolean;
  /** The tracker, from the one with which the call is brought to its beginning. */
  readonly track?: (scripted: ScriptedPlaybackTracker, begun: () => boolean) => PlaybackTracker;
  readonly solo?: boolean;
  /** Whether the model at times takes very long over words, and asks back only then. */
  readonly late?: boolean;
}

/** The answer that a slow model still owes, to the words it was asked about last. */
interface Owed {
  answer: ((resolution: Resolution) => void) | null;
}

/** The call's own resolver, but for the words that the model takes as long over as the test says. */
const slowOver =
  (owed: Owed) =>
  (real: ConversationParts): ConversationParts => ({
    ...real,
    resolver: {
      resolve: (input) =>
        input.utterance === LATE
          ? new Promise<Resolution>((resolve) => {
              owed.answer = resolve;
            })
          : real.resolver.resolve(input),
      reset: () => {
        real.resolver.reset();
      },
      endTask: () => {
        real.resolver.endTask?.();
      },
      asksAboutChange: (resolution) => real.resolver.asksAboutChange?.(resolution) === true,
      forgetQuestion: (resolution) => {
        real.resolver.forgetQuestion?.(resolution);
      },
    },
  });

class Talk {
  /** How often a request was sent or withdrawn for a spoken yes, and for a 1. */
  bySpeech = 0;
  byKey = 0;
  /**
   * How often the call asked back only once a silence had the question read again, how often the
   * caller then heard that the first 1 did not count, and how often a 1 acted once the question had
   * been heard again after that.
   */
  askedBackLate = 0;
  toldHeld = 0;
  actedAfterHeld = 0;
  /**
   * The question back that the call asked late, while nothing has ended the wait that began with it:
   * how many lines had been said by then, and which confirmation was pending.
   */
  private askedBack: { readonly lines: number; readonly confirmation: unknown } | null = null;
  /** How often a question was read for the keys alone. */
  forKeysAlone = 0;
  /** How often a clear yes came once the call had asked for a yes or no by itself. */
  askedOutright = 0;
  /** How often a no got the line about the cancelling again, and how often it got nothing. */
  cancelledAgain = 0;
  cancelledOnce = 0;
  /** What each spoken answer came to, by the log. */
  readonly results = new Set<string>();
  /** How many lines had been said when the caller last did anything. */
  private linesAtSign = 0;
  /** The caller made a sound that no words have followed yet: it counts as the next words' own. */
  private sound = false;
  /** When the last words of the caller came. */
  private wordsAt = -Infinity;
  /** How many lines had been said at the platform's last report of the call's own speech. */
  private linesReported: number | null = null;
  /** When each question, by its place among the lines said, was heard to its end. */
  private readonly heardAt = new Map<number, number>();
  /** Which bare answer the caller may be left without a word for, until when. */
  private taken: { readonly answers: readonly string[]; readonly until: number } | null = null;
  private stale = false;

  private constructor(
    readonly h: ConversationHarness,
    private readonly kind: Kind,
    private readonly random: () => number,
    private readonly owed: Owed,
  ) {}

  static async begin(kind: Kind, seed: number): Promise<Talk> {
    let begun = false;
    const { track } = kind;
    const tracked: Track | undefined =
      track === undefined ? undefined : (scripted) => track(scripted, () => begun);
    const owed: Owed = { answer: null };
    const options = {
      ...(tracked === undefined ? {} : { track: tracked }),
      ...(kind.late === true ? { parts: slowOver(owed) } : {}),
    };
    const h = await (kind.solo === true ? soloCall(options) : staffedCall(options));
    const talk = new Talk(h, kind, seeded(seed), owed);
    // A third of the calls begins with a request that can be withdrawn, and a third with a draft.
    if (seed % 3 === 0) {
      await sendRemoval(h);
      await offerWithdrawal(h);
    } else if (seed % 3 === 1) await draftRemoval(h);
    begun = true;
    // On half of the calls the platform reports when the call itself speaks.
    if (seed % 2 === 0) talk.reports(SPEECH_ON, SPEECH_OFF);
    return talk;
  }

  private pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.random() * items.length)] as T;
  }

  /** How often the request service was asked to send or withdraw. */
  acts(): number {
    return this.h.trace.filter((step) => /^facade request\.(?:submit|withdraw)$/u.test(step))
      .length;
  }

  /** The platform tells the call this of the caller. */
  private hear(message: Wire): void {
    this.h.callSession.onMessage(inbound(message));
    this.linesAtSign = this.h.said().length;
    if (message === INTERRUPT) this.sound = true;
    else if (message.type === 'prompt') {
      this.sound = false;
      this.wordsAt = this.h.scheduler.now();
    }
    // Words and keys end the wait that a late question back began, or take it over.
    if (message !== CALLER_ON && message !== CALLER_OFF && message !== INTERRUPT) {
      this.askedBack = null;
    }
  }

  /**
   * Whether a 1 pressed now can send and withdraw nothing because of a question back that came late:
   * the same confirmation is pending, neither words nor a key have come since the call asked, and the
   * question has not been said again.
   */
  private heldByQuestionBack(): boolean {
    const { h, askedBack } = this;
    if (askedBack === null) return false;
    if (h.callSession.gate.pending()?.id !== askedBack.confirmation) return false;
    return !h
      .said()
      .slice(askedBack.lines)
      .some((line) => QUESTION.test(line));
  }

  /**
   * The model takes very long over words of the caller, who had heard the question to its end. After
   * the time that an answer is waited for, the call reads the question again by itself. Only then
   * does the answer come, and the call asks how many should remain: while that reading is said, or
   * once it was heard. Mostly the caller then presses 1, and again when the first one did not count.
   */
  private async asksBackLate(): Promise<void> {
    const { h, owed } = this;
    if (h.callSession.paused() || h.view().ended) return;
    if (h.callSession.gate.pending() === null) return;
    await this.hearsTheQuestion();
    if (h.callSession.gate.pending()?.state !== 'armed') return;
    this.taken = null;
    const acts = this.acts();
    owed.answer = null;
    this.hear(CALLER_ON);
    await h.settle(500);
    this.hear(CALLER_OFF);
    this.hear(prompt(LATE));
    await h.settle();
    const lines = h.said().length;
    await h.settle(ANSWER_AWAITED_MS);
    const read = h
      .said()
      .slice(lines)
      .some((line) => QUESTION.test(line));
    if (this.random() < 0.6) await this.hearsTheQuestion();

    const answers = owed.answer as Owed['answer'];
    owed.answer = null;
    if (answers === null) return;
    const before = h.said().length;
    answers({
      kind: 'clarify',
      question: { kind: 'howManyRemain', item: lineOf(h, COFFEE).item },
    });
    await h.settle();
    expect(this.acts(), 'nothing but a yes or a 1 sends or withdraws').toBe(acts);
    const confirmation = h.callSession.gate.pending()?.id ?? null;
    if (confirmation === null || !h.said().slice(before).includes(HOW_MANY)) return;
    if (!read) return;
    this.askedBackLate += 1;
    this.askedBack = { lines: h.said().length, confirmation };

    if (!this.kind.consents || this.random() < 0.3) return;
    await this.hearsTheQuestion();
    if (!this.heldByQuestionBack()) return;
    const said = h.said().length;
    this.pressesOne();
    await h.settle(1_000);
    const heard = h.said().slice(said);
    const place = heard.findIndex((line) => ONE_HELD.includes(line));
    if (place < 0) return;
    this.toldHeld += 1;
    // That 1 found the question heard to its end, and did not count because of the words alone. The
    // question comes again, or the line in its place while the bill cannot be checked, and only a 1
    // after the caller has heard the question can act.
    const next = heard[place + 1] ?? '';
    expect(
      QUESTION.test(next) || next.startsWith(NO_READING),
      `the question follows in "${heard.join('" "')}"`,
    ).toBe(true);
    const sofar = this.acts();
    this.pressesOne();
    await h.settle();
    expect(this.acts(), 'a 1 before the question was heard again').toBe(sofar);
    await this.hearsTheQuestion();
    const waits = h.callSession.gate.pending()?.id === confirmation;
    this.pressesOne();
    await h.settle();
    // Once the question itself was read again and heard, nothing stands against that 1.
    if (waits && QUESTION.test(next)) {
      expect(this.acts(), 'the 1 after the question was heard again acts, once').toBe(sofar + 1);
    }
    if (this.acts() > sofar) this.actedAfterHeld += 1;
  }

  /** The platform tells the call this of the call's own speech. */
  private reports(...messages: readonly Wire[]): void {
    for (const message of messages) this.h.callSession.onMessage(inbound(message));
    this.linesReported = this.h.said().length;
  }

  async step(): Promise<void> {
    const { h } = this;
    const paused = h.callSession.paused();
    const before = h.said().length;
    await this.takesStep();
    // At most one star comes in a step. With none, speech was on, or paused, for all that was said.
    if (h.callSession.paused() !== paused) return;
    for (const line of h.said().slice(before)) {
      if (!QUESTION.test(line)) continue;
      expect(FOR_KEYS_ALONE.test(line), `"${line}", with speech ${paused ? 'paused' : 'on'}`).toBe(
        paused,
      );
      if (paused) this.forKeysAlone += 1;
    }
  }

  /**
   * The caller asks for a request by key, or to withdraw the one that is open. The 1 on the way chooses
   * an item, and a caller who never presses a 1 does not go that way.
   */
  private async opensByKey(): Promise<void> {
    const { h } = this;
    const nothingOpen = h.fakes.request.open() === null;
    if (nothingOpen && !this.kind.consents) return;
    this.taken = null;
    for (const key of nothingOpen ? ['#', '1', '2'] : ['6']) {
      this.hear(keyPress(key));
      await h.settle();
    }
  }

  private async takesStep(): Promise<void> {
    const { h } = this;
    // While speech is paused there is no other way to a question.
    const byKey = h.callSession.paused() && h.callSession.gate.pending() === null;
    if (byKey && this.random() < 0.5) {
      const acts = this.acts();
      await this.opensByKey();
      expect(this.acts(), 'opening a question sends and withdraws nothing').toBe(acts);
      return;
    }
    if (this.kind.late === true && this.random() < 0.15) return this.asksBackLate();
    const roll = this.random();
    if (roll < 0.35) return this.says();
    const acts = this.acts();
    if (roll < 0.42 && this.kind.consents) {
      this.pressesOne();
      await h.settle();
      return;
    }
    let cancelled = false;
    if (roll < 0.75) await this.hearsTheQuestion();
    else if (roll < 0.8) {
      this.taken = null;
      const pending = h.callSession.gate.pending() !== null;
      // Of all keys, the one that is a no is met most.
      const key = this.random() < 0.3 ? '2' : this.pick(OTHER_KEYS);
      this.hear(keyPress(key));
      cancelled = key === '2' && pending;
      if (cancelled) this.settledBy(NO);
    } else if (roll < 0.83) this.hear(INTERRUPT);
    else if (roll < 0.88) await h.settle(this.pick([100, 1_000, 5_000, 12_000]));
    else this.shop();
    await h.settle();
    expect(this.acts(), 'nothing but a yes or a 1 sends or withdraws').toBe(acts);
    if (cancelled) await this.saysNoAgain();
    // Most questions heard to their end are answered at once, one way or another.
    if (roll >= 0.42 && roll < 0.65) await this.says();
    else if (roll >= 0.65 && roll < 0.7) await this.asksAndGoesOn();
  }

  /**
   * The caller asks something, does not wait for the answer, and then says nothing for a while: the
   * words are never worked out.
   */
  private async asksAndGoesOn(): Promise<void> {
    const { h } = this;
    const acts = this.acts();
    this.taken = null;
    this.scriptSlow();
    this.hear(CALLER_ON);
    await h.settle(this.pick(SPEAKING_MS));
    this.hear(CALLER_OFF);
    this.hear(prompt(SLOW));
    await h.settle(this.pick([100, 1_000, 2_000]));
    this.hear(this.random() < 0.7 ? keyPress('5') : INTERRUPT);
    await h.settle(this.pick([1_000, 6_000, 12_000]));
    expect(this.acts(), 'nothing but a yes or a 1 sends or withdraws').toBe(acts);
    if (this.random() < 0.5) await this.hearsTheQuestion();
    if (this.random() < 0.7) await h.settle(6_000);
    await this.says();
  }

  /**
   * The caller says no once more after a no or a 2 that cancelled, a few times: over the line that told
   * of it, or once it was heard. The line comes again only when certainly nobody heard any of it, and
   * says what is so by then. Nothing else is said for it, and no model is asked.
   */
  private async saysNoAgain(): Promise<void> {
    const { h } = this;
    while (this.random() < 0.7) {
      if (this.random() < 0.1) this.shop();
      await h.settle(this.pick([0, 300, 1_000, 3_000]));
      const way = this.linesReported === null ? 'not told' : this.pick(HEARD);
      const lines = h.said();
      const last = lines.at(-1) ?? '';
      // Whether anything has been reported since the last line was sent, whatever it was about.
      const unreported = lines.length > (this.linesReported ?? 0);
      if (way === 'in part') this.reports(SPEECH_ON);
      else if (way === 'all') this.reports(SPEECH_ON, piece(last), SPEECH_OFF);
      this.hear(CALLER_ON);
      if (way === 'in part') this.reports(SPEECH_OFF, piece(last.slice(0, 7)));
      if (way !== 'all') this.hear(INTERRUPT);
      await h.settle(this.pick(SPEAKING_MS));
      this.hear(CALLER_OFF);

      const { taken } = this;
      const about =
        taken !== null &&
        taken.answers === NO &&
        h.scheduler.now() <= taken.until &&
        !h.callSession.paused() &&
        !h.view().ended &&
        h.callSession.gate.pending() === null;
      if (!about) this.taken = null;
      const acts = this.acts();
      const asked = h.intents.calls;
      const before = h.said().length;
      this.hear(prompt(this.pick(NO)));
      await h.settle();
      expect(this.acts(), 'a no sends and withdraws nothing').toBe(acts);
      const again = h
        .said()
        .slice(before)
        .filter((line) => CANCELLED.test(line));
      const open = h.fakes.request.open() !== null;
      for (const line of again) {
        if (line.includes(STILL_OPEN)) expect(open, `"${line}" is so`).toBe(true);
      }
      if (!about) return;
      expect(h.intents.calls, 'how often the model was asked').toBe(asked);
      // Something else that was said since may have settled it: then there is no more to hold it to.
      if (!CANCELLED.test(last) || before !== lines.length) continue;
      const unheard = way === 'unheard' && unreported;
      expect(again, `after "${last}", which was heard: ${way}`).toHaveLength(unheard ? 1 : 0);
      if (!unheard) this.cancelledOnce += 1;
      else {
        this.cancelledAgain += 1;
        if (!last.includes('not withdrawn')) expect(again).toEqual([last]);
      }
    }
  }

  private scriptSlow(): void {
    this.h.intents.script(SLOW, {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 2_500,
    });
  }

  private settledBy(answers: readonly string[]): void {
    this.taken = { answers, until: this.h.scheduler.now() + JUST_ANSWERED_MS };
  }

  /** The question in flight is heard to its end, and the guard window passes. */
  private async hearsTheQuestion(): Promise<void> {
    const { h } = this;
    await h.settle();
    // One that is still queued behind another line has not been said, and cannot be heard.
    const id = h.callSession.gate.pending()?.utteranceId ?? null;
    if (!h.tracker.sent().some((line) => line.id === id)) return;
    const place = h.said().findLastIndex((line) => QUESTION.test(line));
    if (!this.heardAt.has(place)) this.heardAt.set(place, h.scheduler.now());
    await h.armReadback();
  }

  private pressesOne(): void {
    const { h } = this;
    const acts = this.acts();
    this.taken = null;
    const place = h.said().findLastIndex((line) => QUESTION.test(line));
    const heardAt = this.heardAt.get(place) ?? Infinity;
    const held = this.heldByQuestionBack();
    this.hear(keyPress('1'));
    if (held) {
      expect(this.acts(), 'the first 1 after a question back sends and withdraws nothing').toBe(
        acts,
      );
    }
    if (this.acts() === acts) return;
    this.byKey += 1;
    this.settledBy(YES);
    expect(h.scheduler.now(), 'a 1 after the question and the guard window').toBeGreaterThanOrEqual(
      heardAt + GUARD_MS,
    );
    this.wasRight();
  }

  /** With nothing waiting the caller mostly asks for something that has a question to follow. */
  private wordsToSay(): string {
    const roll = this.random();
    if (this.h.callSession.gate.pending() === null && roll < 0.7) {
      return this.pick(this.h.fakes.request.open() === null ? CHANGES : [STATUS]);
    }
    if (roll < 0.5 && this.kind.consents) return this.pick(YES);
    return roll < 0.55 ? this.pick(NO) : this.pick(OTHER_WORDS);
  }

  private async says(): Promise<void> {
    const { h } = this;
    await h.settle(this.pick(BEFORE_MS));
    const words = this.wordsToSay();
    if (words === STATUS) {
      h.intents.script(STATUS, { kind: 'intent', intent: { kind: 'query', field: 'status' } });
    } else if (words === SLOW) this.scriptSlow();
    // The call asked for a yes or no by itself, and nothing has come from the caller since.
    const asked = h.said().at(-1) === YES_OR_NO && h.said().length > this.linesAtSign;
    const { sound } = this;
    // The caller begins; at times nothing tells the call of it.
    const beganAt = h.scheduler.now();
    const reported = this.random() < 0.9;
    if (reported) this.hear(CALLER_ON);
    if (this.random() < 0.2) this.hear(INTERRUPT);
    await h.settle(this.pick(SPEAKING_MS));
    if (reported) this.hear(CALLER_OFF);

    const heard = !h.callSession.paused() && !h.view().ended;
    const pending = h.callSession.gate.pending() !== null;
    const acts = this.acts();
    const lines = h.said();
    const { taken } = this;
    const mayBeSilent =
      taken?.answers.includes(words) === true && h.scheduler.now() <= taken.until && !pending;
    if (!mayBeSilent) this.taken = null;
    this.hear(prompt(words));
    const isYes = YES.some((yes) => yes === words);
    // An outcome that the caller's voice cut off can be said again before the words are over.
    const nothingSince = lines.at(-1) === YES_OR_NO;
    if (asked && nothingSince && heard && pending && isYes) {
      this.askedOutright += 1;
      const came = this.lastResult();
      expect(came, `what "${words}" came to after "${lines.slice(-5).join('" "')}"`).toMatch(
        sound ? /^yes (?:consented|stale|began-early)$/u : /^yes (?:consented|stale)$/u,
      );
    }
    if (this.acts() > acts) {
      this.bySpeech += 1;
      this.settledBy(YES);
      expect(this.whyNot(words, beganAt, lines), `nothing stood against "${words}"`).toBeNull();
      this.wasRight();
    } else if (pending && NO.some((no) => no === words) && heard) {
      expect(h.callSession.gate.pending(), 'a no cancels').toBeNull();
      this.settledBy(NO);
      await h.settle();
      expect(h.said().length, 'the caller hears of it').toBeGreaterThan(lines.length);
      return this.saysNoAgain();
    }
    await h.settle();
    if (!heard || mayBeSilent || this.random() < 0.5) return;
    await h.settle(ANSWERED_WITHIN_MS);
    expect(h.said().length, `something is said to "${words}"`).toBeGreaterThan(lines.length);
  }

  /** What the last answer to a question came to, by the log. */
  private lastResult(): string {
    const last = this.h.capture.records().findLast(({ event }) => event === 'spokenAnswer');
    return last === undefined ? '' : `${String(last.answer)} ${String(last.result)}`;
  }

  /** What stands against these words sending or withdrawing; null for nothing. */
  private whyNot(words: string, beganAt: number, lines: readonly string[]): string | null {
    if (!YES.some((yes) => yes === words)) return 'they are no clear yes';
    const place = lines.findLastIndex((line) => line !== YES_OR_NO);
    const last = lines[place] ?? '';
    if (!QUESTION.test(last)) return 'the question was not the last thing said';
    if (FOR_KEYS_ALONE.test(last)) return 'the question was read for the keys alone';
    const heardAt = this.heardAt.get(place);
    if (heardAt === undefined) return 'the question was not heard to its end';
    const from = heardAt + GUARD_MS;
    if (!(beganAt > from)) return 'they began too early';
    const inTime = WORDS_LATE_MS + FOR_EACH_WORD_MS * words.split(' ').length;
    if (this.wordsAt - from < inTime) return 'they came too soon';
    return null;
  }

  /** The consent was one that the request service could act on: nothing had changed under it. */
  private wasRight(): void {
    const last = this.h.fakes.calls.findLast(
      ({ method }) => method === 'request.submit' || method === 'request.withdraw',
    );
    if (last?.method === 'request.submit') expect(last.result.ok, 'it was sent').toBe(true);
    else if (last?.method === 'request.withdraw') {
      expect(last.result.ok, 'it was withdrawn').toBe(true);
    } else throw new Error('The request service was not asked.');
  }

  /** Something changes at the checkout. */
  private shop(): void {
    const { register, request, requests } = this.h.fakes;
    const roll = this.random();
    if (roll < 0.25) {
      this.stale = !this.stale;
      register.setAvailability(this.stale ? 'stale' : null);
    } else if (roll < 0.4) register.scan(BREAD);
    else if (roll < 0.55) register.setQuantity(this.pick([COFFEE, RICE]), this.pick([1, 2, 3, 4]));
    else {
      const open = request.open();
      if (open === null) return;
      const next = this.pick(['DELIVERED', 'APPROVED_PENDING', 'DECLINED'] as const);
      requests.update(open.requestId, {
        status: next,
        ...(next === 'DECLINED' ? { decision: 'declined' } : {}),
      });
    }
  }

  /** Nobody does anything any more: what waits runs out, and the call falls silent. */
  async end(): Promise<void> {
    const { h } = this;
    const acts = this.acts();
    await h.settle(60_000);
    expect(h.callSession.gate.pending(), 'what waits at the end').toBeNull();
    // A solo demo that nobody goes on with says goodbye and ends the call.
    if (this.kind.solo === true) await h.settle(300_000);
    h.fresh();
    await h.settle(120_000);
    expect(h.fresh(), 'said for ever').toEqual([]);
    expect(this.acts()).toBe(acts);
    for (const { event, answer, result } of h.capture.records()) {
      if (event === 'spokenAnswer') this.results.add(`${String(answer)} ${String(result)}`);
    }
  }
}

async function walk(kind: Kind, seeds: number, steps: number): Promise<readonly Talk[]> {
  const talks: Talk[] = [];
  for (let seed = 1; seed <= seeds; seed += 1) {
    const talk = await Talk.begin(kind, seed);
    const begunWith = talk.acts();
    for (let step = 0; step < steps; step += 1) await talk.step();
    await talk.end();
    if (!kind.consents) expect(talk.acts(), `seed ${String(seed)}`).toBe(begunWith);
    talks.push(talk);
  }
  return talks;
}

describe('[T06] whole conversations at random', () => {
  it.each([
    { call: 'a staffed call', solo: false },
    { call: 'a solo call', solo: true },
  ])(
    '[T06][F05] $call: a request is sent or withdrawn only for a clear yes that the caller began after hearing the whole question, with nothing said since, or for a 1 after it; and whoever speaks hears something',
    async ({ solo }) => {
      const talks = await walk({ consents: true, solo }, 60, 60);
      const count = (of: (talk: Talk) => number): number =>
        talks.reduce((sum, talk) => sum + of(talk), 0);
      expect(
        count((talk) => talk.bySpeech),
        'a yes counted at times',
      ).toBeGreaterThan(50);
      expect(
        count((talk) => talk.byKey),
        'and so did a 1',
      ).toBeGreaterThan(10);
      expect(
        count((talk) => talk.forKeysAlone),
        'a question was read for the keys alone at times',
      ).toBeGreaterThan(10);
      expect(
        count((talk) => talk.askedOutright),
        'a yes answered "Please say yes or no." at times',
      ).toBeGreaterThan(10);
      expect(
        count((talk) => talk.cancelledAgain),
        'a no got the line about the cancelling again at times',
      ).toBeGreaterThan(20);
      expect(
        count((talk) => talk.cancelledOnce),
        'and got nothing at others',
      ).toBeGreaterThan(20);
      const results = new Set(talks.flatMap((talk) => [...talk.results]));
      expect([...results], 'and fell short of each thing at others').toEqual(
        expect.arrayContaining([
          'no cancelled',
          'unclear unclear',
          'yes began-early',
          'yes consented',
          'yes held',
          'yes not-armed',
          'yes not-last-said',
          'yes start-unknown',
        ]),
      );
    },
  );

  it('[T06][F05] with a model that at times takes so long that the question is read again in the silence, and asks back only then: the first 1 after that question sends and withdraws nothing, the caller hears so and the question again, and only a 1 after that was heard counts', async () => {
    const talks = await walk({ consents: true, late: true }, 60, 60);
    const count = (of: (talk: Talk) => number): number =>
      talks.reduce((sum, talk) => sum + of(talk), 0);
    expect(
      count((talk) => talk.askedBackLate),
      'the question back came after such a reading',
    ).toBeGreaterThan(100);
    expect(
      count((talk) => talk.toldHeld),
      'the caller heard that the first 1 after it did not count',
    ).toBeGreaterThan(70);
    expect(
      count((talk) => talk.actedAfterHeld),
      'and a 1 after the question was heard again sent or withdrew',
    ).toBeGreaterThan(70);
    expect(
      count((talk) => talk.bySpeech),
      'a yes counted at times too',
    ).toBeGreaterThan(30);
  });

  it('[T06][F05] with no clear yes and no 1, nothing the caller says or presses sends or withdraws anything', async () => {
    await walk({ consents: false }, 60, 60);
  });

  it('[T06][F05] with a tracker that knows no line to be over, no yes and no 1 does either', async () => {
    const never = createFailClosedPlaybackTracker();
    // From the first random step on, no line is known to have been heard.
    const track: Kind['track'] = (scripted, begun) => ({
      ...scripted,
      answer: (id) => (begun() ? never.answer(id) : scripted.answer(id)),
    });
    const talks = await walk({ consents: true, track }, 60, 60);
    expect(talks.every((talk) => talk.bySpeech + talk.byKey === 0)).toBe(true);
  });
});
