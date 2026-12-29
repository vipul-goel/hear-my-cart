import { DraftIdSchema, RequestIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { createScriptedPlaybackTracker } from '../playback/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  prompt,
  sentencesOf,
} from '../playback/test-support.js';
import {
  MAX_INTERRUPTED_READBACKS,
  type ConfirmationRequest,
  type ScriptedPlaybackTracker,
  type SpeechTurn,
} from '../types.js';
import { ANSWER_AWAITED_MS } from './silence.js';
import {
  GUARD_MS,
  NOT_COUNTED,
  QUIET_MS,
  READBACK,
  WELL_AFTER_MS,
  eventTracker,
  harness,
  spokenForMs,
  type CallHarness,
} from './test-support.js';

/*
 * Several presses of 1 in a row on a whole call, while words of the caller or a question of the
 * call's own are open (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). The call has asked
 * "Do you mean tea?", say, and the caller presses 1 twice for it. The first press sends nothing and
 * has the question of the confirmation asked again; no press after it sends anything either, until
 * that reading was heard to its end and the guard window has passed. Then one does, once. Any other
 * key but 2 and star that comes before that reading was sent is dropped without a word as well: the
 * question is on its way, which is also what a 7 asks for.
 *
 * The platform is played by the test: it says the lines one after another, reports what it has said,
 * and is or is not cut off by a key.
 */

const WORDS = 'how many packets are there';
const ASKED_BACK = 'Do you mean tea?';
/** From a line that is sent to the first sound of it, and how long one sentence takes. */
const BEGINS_AFTER_MS = 300;
const SENTENCE_MS = 1_000;

/** The trackers with which a call can know that a line was heard: the second does as the test says. */
const KINDS = ['the event tracker', 'the scripted tracker'] as const;
type Kind = (typeof KINDS)[number];

type Subject = ConfirmationRequest['subject'];
const DRAFT: Subject = { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') };
const OFFER: Subject = { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') };

interface Sentence {
  /** The line it belongs to, counted from the first that the call sent. */
  readonly line: number;
  readonly text: string;
  /** Whether it is the last of a reading of the question. */
  readonly endsReading: boolean;
}

/** One call, with a platform that says what it is sent. */
class Call {
  readonly h: CallHarness;
  readonly lines: string[] = [];
  readonly kind: Kind;
  /** How often something was sent or withdrawn. */
  consents = 0;
  /** The words that the flow was handed, oldest first: it answers none of them by itself. */
  readonly handed: SpeechTurn[] = [];
  private readonly scripted: ScriptedPlaybackTracker | null;
  private readonly cuts: boolean;
  private readonly toSay: Sentence[] = [];
  private speaking = false;
  private nextAt = Infinity;
  /** The last reading that was said to its end, and when. */
  private heard = { line: -1, at: -Infinity };
  /** The first line that can answer for the words, or the question back, that are open. */
  private openSince = 0;

  constructor(kind: Kind, cuts: boolean, subject: Subject = DRAFT) {
    const scripted = createScriptedPlaybackTracker();
    this.kind = kind;
    this.scripted = kind === 'the event tracker' ? null : scripted;
    this.cuts = cuts;
    this.h = harness(this.scripted === null ? eventTracker : () => scripted);
    this.h.onSpeech = (turn) => void this.handed.push(turn);
    this.h.ask({ subject, expiresAt: this.h.scheduler.now() + 600_000 });
  }

  get state(): string | undefined {
    return this.h.session.gate.pending()?.state;
  }

  /** What was sent since is handed to the platform, which begins to say it a little later. */
  collect(): void {
    this.h.send();
    for (const text of this.h.fresh()) {
      const line = this.lines.push(text) - 1;
      const sentences = sentencesOf(text);
      sentences.forEach((sentence, at) => {
        const endsReading = text === READBACK && at === sentences.length - 1;
        this.toSay.push({ line, text: sentence, endsReading });
      });
      if (!this.speaking && this.nextAt === Infinity) {
        this.nextAt = this.h.scheduler.now() + BEGINS_AFTER_MS;
      }
    }
  }

  /** Time passes, and the platform goes on saying what it has. With none, not even a line is sent. */
  pass(ms: number): void {
    if (ms === 0) return;
    const until = this.h.scheduler.now() + ms;
    this.collect();
    while (this.h.scheduler.now() < until) {
      const now = this.h.scheduler.now();
      this.h.scheduler.advanceBy(Math.min(100, until - now, Math.max(this.nextAt - now, 0)));
      this.collect();
      if (this.h.scheduler.now() >= this.nextAt) this.platformStep();
      this.collect();
    }
  }

  private platformStep(): void {
    const { h } = this;
    const now = h.scheduler.now();
    if (!this.speaking) {
      this.speaking = true;
      this.nextAt = now + SENTENCE_MS;
      h.hear(SPEECH_ON);
      return;
    }
    const said = this.toSay.shift();
    if (said !== undefined) h.hear(piece(said.text));
    if (said?.endsReading === true) {
      this.heard = { line: said.line, at: now };
      const reading = h.session.gate.pending()?.utteranceId ?? null;
      const latest = said.line === this.lines.lastIndexOf(READBACK);
      if (reading !== null && latest) this.scripted?.finish(reading);
    }
    this.nextAt = now + SENTENCE_MS;
    if (this.toSay.length > 0) return;
    this.speaking = false;
    this.nextAt = Infinity;
    h.hear(SPEECH_OFF);
  }

  /**
   * Everything that waits is said, and the guard window after it passes. A reading that was cut off is
   * waited for as well: it is sent again once the caller has had time to speak.
   */
  playOut(): void {
    this.collect();
    for (let steps = 0; steps < 400; steps += 1) {
      const cutOffReading = this.h.session.gate.pending()?.utteranceId === null;
      if (this.toSay.length === 0 && !this.speaking && !cutOffReading) break;
      this.pass(100);
    }
    expect(this.toSay, 'all was said').toEqual([]);
    this.pass(GUARD_MS);
  }

  /** What is asked from here on is no answer to an earlier reading. */
  open(): void {
    this.collect();
    this.openSince = this.lines.length;
  }

  askBack(): void {
    this.open();
    const ran = this.handed.at(-1)?.turn.act(() => {
      this.h.session.speech.say({ priority: 'answer', render: () => ASKED_BACK, asksBack: true });
    });
    expect(ran, 'the flow asks back about the last words').toBe(true);
    this.collect();
  }

  /** What is being said is cut off, and the rest of it is dropped. */
  private cut(): void {
    const [saying] = this.toSay.splice(0);
    this.speaking = false;
    this.nextAt = Infinity;
    this.h.hear(...cutOff(saying?.text.split(' ')[0]));
  }

  /** The caller says this: the platform reports when that began, and the voice cuts the speech off. */
  says(words: string, afterMs = 1_000, forMs = 800): void {
    this.pass(afterMs);
    this.h.hear(CALLER_ON);
    if (this.speaking) this.cut();
    this.pass(forMs);
    this.answered(() => {
      this.h.hear(CALLER_OFF, prompt(words));
    });
  }

  /** A 1, unless another key is given. What the call was told of it is returned. */
  press(digit = '1'): string[] {
    const told = this.answered(() => {
      this.h.hear(keyPress(digit));
    });
    if (this.cuts && this.speaking) this.cut();
    return told;
  }

  /**
   * Nothing is sent or withdrawn unless a reading that came after what is open was said to its end,
   * no other has been sent since, and the guard window has passed.
   */
  private answered(input: () => void): string[] {
    const { h } = this;
    const before = h.told.length;
    input();
    const told = h.told.slice(before).filter((what) => what !== 'caller active');
    if (told.includes('consented')) {
      this.consents += 1;
      expect(this.heard.line, 'a new reading was heard').toBeGreaterThanOrEqual(this.openSince);
      expect(this.heard.line, 'and it was the last').toBe(this.lines.lastIndexOf(READBACK));
      expect(h.scheduler.now() - this.heard.at).toBeGreaterThanOrEqual(GUARD_MS);
    }
    expect(this.consents, 'once at most').toBeLessThanOrEqual(1);
    return told;
  }
}

/**
 * What the call is told of a 1 while the question is being read. The event tracker does not know what
 * becomes of a line that is being said, and a key then has the question read again.
 */
const DURING_A_READING: Readonly<Record<Kind, string>> = {
  'the event tracker': 'key reprompted',
  'the scripted tracker': 'key discarded',
};

/** What is open as the caller begins to press, and what the first press then comes to. */
const OPEN = {
  'words not worked out': (call: Call): string => {
    call.playOut();
    expect(call.state).toBe('armed');
    call.says(WORDS);
    call.open();
    return 'key held';
  },
  'a question back that was heard': (call: Call): string => {
    call.playOut();
    call.says(WORDS);
    call.askBack();
    call.playOut();
    expect(call.lines).toEqual([READBACK, ASKED_BACK]);
    return 'key held';
  },
  'one that waits behind a reading': (call: Call): string => {
    // The silence had the question read again before the flow asked back.
    call.playOut();
    call.says(WORDS);
    call.pass(ANSWER_AWAITED_MS + BEGINS_AFTER_MS + SENTENCE_MS);
    expect(call.lines).toEqual([READBACK, READBACK]);
    call.askBack();
    expect(call.state).toBe('reading');
    return DURING_A_READING[call.kind];
  },
  'one just said after a reading': (call: Call): string => {
    // As above, and the caller lets both be said. The event tracker knows that the question was heard
    // once all of it was said, so the guard window runs only then.
    call.playOut();
    call.says(WORDS);
    call.pass(ANSWER_AWAITED_MS + BEGINS_AFTER_MS + SENTENCE_MS);
    call.askBack();
    call.pass(SENTENCE_MS * 2 + 100);
    expect(call.lines).toEqual([READBACK, READBACK, ASKED_BACK]);
    const reading = call.kind === 'the event tracker';
    expect(call.state).toBe(reading ? 'reading' : 'armed');
    return reading ? 'key discarded' : 'key held';
  },
  'one that waits behind a replay': (call: Call): string => {
    // The words come while the question is read: they hold it, and it is read again once the caller
    // has had time to finish. That reading does not end the hold, and the question back marks it.
    call.pass(BEGINS_AFTER_MS + 100);
    call.says(WORDS);
    call.pass(QUIET_MS + BEGINS_AFTER_MS + SENTENCE_MS);
    expect(call.lines).toEqual([READBACK, READBACK]);
    call.askBack();
    expect(call.state).toBe('reading');
    return DURING_A_READING[call.kind];
  },
} as const;
type Open = keyof typeof OPEN;
const ALL_OPEN = Object.keys(OPEN) as Open[];

const GAPS_MS = [0, 1, GUARD_MS, 800, 1_500, 3_000];
const after = (gaps: readonly (readonly number[])[], more: readonly number[]) =>
  gaps.flatMap((some) => more.map((gap) => [...some, gap]));
const TWO = GAPS_MS.map((gap) => [gap]);
const THREE = after(TWO, GAPS_MS);
const FOUR = after(THREE, GAPS_MS);

const PLACES = KINDS.flatMap((kind) =>
  ALL_OPEN.flatMap((open) => [true, false].map((cuts) => ({ kind, open, cuts }))),
);

/**
 * Whatever came of the presses, the caller now waits for what the call says and presses 1 once after
 * it. When the question was the last thing said, and the call can tell that it was heard, that 1 sends
 * the request. Otherwise it has the question asked again: a question back was said after it, or the
 * tracker is not sure, since a key came before the reading began. So it does once more when the
 * question was only read again because a key had cut it off, which does not answer for the words.
 */
function thenOneSends(call: Call): void {
  for (let round = 0; round < 4 && call.consents === 0; round += 1) {
    call.playOut();
    if ((call.h.session.gate.pending()?.interruptions ?? 0) >= MAX_INTERRUPTED_READBACKS) {
      // Cut off three times, the question is not read again by itself: the caller asks for it.
      if (call.state !== 'armed') {
        expect(call.press()).toEqual(['key discarded']);
        expect(call.press('7')).toEqual(['key repeating']);
        call.playOut();
      }
    }
    const answersTheQuestion = call.state === 'armed' && call.lines.at(-1) === READBACK;
    const heldBefore = call.h.told.includes('key held');
    const told = call.press();
    if (told.includes('consented')) expect(told).toEqual(['consented', 'key consented']);
    else {
      expect([['key held'], ['key reprompted']]).toContainEqual(told);
      expect(answersTheQuestion && heldBefore, 'one after a new reading counts').toBe(false);
    }
  }
  expect(call.consents).toBe(1);
  call.playOut();
  call.press();
  expect(call.consents).toBe(1);
}

describe('[T06] call session: 1 pressed several times in a row while something is open', () => {
  it.each(PLACES)(
    '[T06] $open, on $kind, a key cuts the speech off: $cuts; two, three and four presses send nothing before a new reading was heard and the guard window has passed, and then one sends, once',
    ({ kind, open, cuts }) => {
      let within = 0;
      for (const gaps of [...TWO, ...THREE, ...FOUR]) {
        const call = new Call(kind, cuts, gaps.length % 2 === 0 ? OFFER : DRAFT);
        const first = OPEN[open](call);
        expect(call.press()).toEqual([first]);
        for (const gap of gaps) {
          call.pass(gap);
          call.press();
        }
        within += call.consents;
        thenOneSends(call);
      }
      // Slow presses do reach the end of the new reading when no key cuts it off. The event tracker
      // is never sure of speech in which a key came.
      if (!cuts && kind !== 'the event tracker') expect(within).toBeGreaterThan(0);
      else expect(within).toBe(0);
    },
  );

  it.each(KINDS.flatMap((kind) => [DRAFT, OFFER].map((subject) => ({ kind, subject }))))(
    '[T06] the second of two quick presses after a question back changes nothing: one line of the gate and one reading, on $kind, for $subject.kind',
    ({ kind, subject }) => {
      for (const gap of [0, 1, 200, BEGINS_AFTER_MS - 1]) {
        const call = new Call(kind, true, subject);
        OPEN['a question back that was heard'](call);
        expect(call.press()).toEqual(['key held']);
        if (gap > 0) call.pass(gap);
        const told = call.press();
        call.collect();
        // Before the lines were sent the press is dropped on every call. Once they were, a tracker
        // that cannot tell whether they are heard has them said again, as for every other key.
        if (gap === 0) expect(told).toEqual(['key discarded']);
        if (told.includes('key discarded')) {
          expect(call.lines).toEqual([READBACK, ASKED_BACK, NOT_COUNTED, READBACK]);
        }
        expect(call.consents).toBe(0);
        thenOneSends(call);
      }
    },
  );

  it.each(
    KINDS.flatMap((kind) =>
      [DRAFT, OFFER].flatMap((subject) =>
        ['7', '3', '0', '#'].map((digit) => ({ kind, subject, digit })),
      ),
    ),
  )(
    '[T06] a $digit after a held 1, before the new reading was sent, changes nothing: the call is told that it was dropped, and the caller hears one line of the gate and one reading, on $kind, for $subject.kind',
    ({ kind, subject, digit }) => {
      for (const open of ALL_OPEN.slice(0, 2)) {
        for (const presses of [1, 2]) {
          const call = new Call(kind, true, subject);
          expect(OPEN[open](call)).toBe('key held');
          const before = call.lines.length;
          expect(call.press()).toEqual(['key held']);
          const waiting = call.h.session.gate.pending();
          for (let press = 0; press < presses; press += 1) {
            expect(call.press(digit)).toEqual(['key discarded']);
          }
          expect(call.h.session.gate.pending(), 'the same question is on its way').toEqual(waiting);
          call.playOut();
          expect(call.lines.slice(before)).toEqual([NOT_COUNTED, READBACK]);
          expect(call.consents).toBe(0);
          expect(call.state, 'the new reading was heard').toBe('armed');
          expect(call.press(), 'and one 1 after it counts').toEqual(['consented', 'key consented']);
          thenOneSends(call);
        }
      }
    },
  );

  const ERRORS = ['before anything is sent for it', 'once the new reading was sent'] as const;
  it.each(PLACES.flatMap((place) => ERRORS.map((when) => ({ ...place, when }))))(
    '[T06][T12] $open, on $kind, a key cuts the speech off: $cuts; the platform reports an error after the first press, $when: nothing is sent before a new reading was heard, and then one 1 sends, once',
    ({ kind, open, cuts, when }) => {
      for (const gaps of [...TWO, ...THREE]) {
        const call = new Call(kind, cuts, gaps.length % 2 === 0 ? OFFER : DRAFT);
        const first = OPEN[open](call);
        expect(call.press()).toEqual([first]);
        if (when === 'once the new reading was sent') call.pass(100);
        call.h.hear(PLATFORM_ERROR);
        for (const gap of gaps) {
          call.pass(gap);
          call.press();
        }
        thenOneSends(call);
      }
    },
  );

  it.each(
    KINDS.flatMap((kind) =>
      [DRAFT, OFFER].flatMap((subject) =>
        ALL_OPEN.slice(0, 2).map((open) => ({ kind, subject, open })),
      ),
    ),
  )(
    '[T06] $open, on $kind, for $subject.kind: after a 1 that did not count, a yes before the new reading was heard sends nothing, and one that began after it does, once',
    ({ kind, subject, open }) => {
      const call = new Call(kind, false, subject);
      expect(OPEN[open](call)).toBe('key held');
      expect(call.press()).toEqual(['key held']);
      call.says('yes');
      expect(call.consents, 'the reading was not over').toBe(0);
      call.playOut();
      expect(call.lines.at(-1)).toBe(READBACK);
      expect(call.state).toBe('armed');
      call.says('yes', WELL_AFTER_MS, spokenForMs('yes'));
      expect(call.consents).toBe(1);
      call.says('yes', WELL_AFTER_MS, spokenForMs('yes'));
      expect(call.consents).toBe(1);
    },
  );
});
