import {
  CallHandleSchema,
  DraftIdSchema,
  RequestIdSchema,
  TurnIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { DTMF_KEYS } from '../../twilio/types.js';
import {
  INTERRUPTION_SIGNALS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationRequest,
  type ConfirmationSubject,
  type PlaybackAnswer,
  type PlaybackTracker,
  type Turn,
  type Utterance,
  type UtteranceId,
} from '../types.js';
import { createGate, type CallConsentGate } from './consent-gate.js';

/*
 * The consent gate when the tracker takes back, once the gate has armed, that the readback finished
 * (docs/FEATURES.md, F08; docs/TEST_PLAN.md, T06). Nothing happens until a key comes. Every key but
 * star and 2 then sends nothing, whatever the tracker answers instead of `finished`: the caller is
 * told so and hears the readback again, and only that new reading can be confirmed.
 *
 * The stand-in speech queue holds every line until the test sends it. The tracker answers for each
 * line what the test has it answer, with or without telling the gate, and can fail to answer. For
 * each consent it is recorded what the tracker answered at that very moment.
 */

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const LIFE_MS = 45_000;
const VERSION = VersionSchema.parse(5);
const CHANGED = VersionSchema.parse(6);

const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const UNCERTAIN = 'Nothing was sent. I will read it again.';

const DRAFT: ConfirmationSubject = { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') };
const WITHDRAWAL: ConfirmationSubject = {
  kind: 'withdrawal',
  requestId: RequestIdSchema.parse('request-a'),
};

/** What the tracker does when it is asked about a line: it answers, or it fails to. */
type Answering = PlaybackAnswer | 'throws';
const TAKEN_BACK = ['unknown', 'not-finished', 'interrupted', 'throws'] as const;
/** Every key that finds a finish taken back. */
const ASKING_KEYS = DTMF_KEYS.filter((key) => key !== '2' && key !== '*');

interface Line {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  state: 'waiting' | 'sent' | 'cancelled';
}

interface Effect {
  readonly kind: 'consented' | ConfirmationEndReason;
  readonly confirmation: Confirmation;
  /** What the tracker answers, as the effect is called, for the reading the confirmation names. */
  readonly answer: Answering | null;
}

interface Fixture {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly lines: Line[];
  readonly effects: Effect[];
  readonly errors: unknown[];
  /** How far the gate's clock is ahead of the timers: a timer that is due has not run yet. */
  clockAheadMs: number;
  /** The version of the target as it is now. */
  version: ConfirmationRequest['targetVersion'];
  /** Runs each time the gate reads the target's version, before it is given. */
  onTargetRead: () => void;
  begin(subject?: ConfirmationSubject): Confirmation;
  /** Sends every line that waits. */
  flush(): void;
  /** The words of every line sent, in order. */
  texts(): string[];
  current(): Confirmation;
  /** The reading the pending confirmation names. */
  reading(): UtteranceId;
  answering(id: UtteranceId): Answering;
  /** The tracker answers this for a line from now on, and tells its listeners. */
  report(id: UtteranceId, answer: Answering): void;
  /** The same, but it tells nobody. */
  know(id: UtteranceId, answer: Answering): void;
  kinds(): Effect['kind'][];
}

function fixture(): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const answers = new Map<UtteranceId, Answering>();
  const listeners = new Set<(id: UtteranceId) => void>();
  const answering = (id: UtteranceId): Answering => answers.get(id) ?? 'not-finished';
  const tracker: PlaybackTracker = {
    variant: 'scripted',
    utteranceSent: () => undefined,
    observe: () => undefined,
    answer(id) {
      const answer = answering(id);
      if (answer === 'throws') throw new Error('the tracker failed');
      return answer;
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observedShapes: () => [],
  };
  const lines: Line[] = [];
  const effects: Effect[] = [];
  const errors: unknown[] = [];
  const happened = (kind: Effect['kind'], confirmation: Confirmation): void => {
    const id = confirmation.utteranceId;
    effects.push({ kind, confirmation, answer: id === null ? null : answering(id) });
  };

  const gate = createGate(
    {
      call: CallHandleSchema.parse('call-handle'),
      clock: { now: () => scheduler.now() + fx.clockAheadMs },
      scheduler,
      guardMs: GUARD_MS,
      quietMs: QUIET_MS,
      tracker,
      speech: {
        say(utterance: Utterance): UtteranceId {
          const id = `u${String(lines.length + 1)}` as UtteranceId;
          lines.push({ id, utterance, state: 'waiting' });
          return id;
        },
        cancel(id: UtteranceId): boolean {
          const line = lines.find((item) => item.id === id);
          if (line?.state !== 'waiting') return false;
          line.state = 'cancelled';
          return true;
        },
      },
      prompts: {
        consentUncertain: () => UNCERTAIN,
        answerNotCounted: () => 'Nothing was sent yet.',
        answerTooEarly: () => 'That came too early.',
        readbackStopped: () => 'It has stopped.',
      },
      effects: {
        consented: (confirmation) => {
          happened('consented', confirmation);
        },
        ended: (confirmation, reason) => {
          happened(reason, confirmation);
        },
      },
    },
    { reportError: (error) => errors.push(error) },
  );

  const sent: string[] = [];
  const fx: Fixture = {
    gate,
    scheduler,
    lines,
    effects,
    errors,
    clockAheadMs: 0,
    version: VERSION,
    onTargetRead: () => undefined,
    begin: (subject = DRAFT) =>
      gate.begin({
        subject,
        targetVersion: VERSION,
        currentTargetVersion: () => {
          fx.onTargetRead();
          return fx.version;
        },
        readback: () => READBACK,
        expiresAt: scheduler.now() + LIFE_MS,
      }),
    flush() {
      for (const line of lines) {
        if (line.state !== 'waiting') continue;
        sent.push(line.utterance.render());
        line.state = 'sent';
      }
    },
    texts: () => [...sent],
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing pending');
      return pending;
    },
    reading() {
      const id = fx.current().utteranceId;
      if (id === null) throw new Error('no reading');
      return id;
    },
    answering,
    report(id, answer) {
      answers.set(id, answer);
      for (const listener of listeners) listener(id);
    },
    know(id, answer) {
      answers.set(id, answer);
    },
    kinds: () => effects.map(({ kind }) => kind),
  };
  return fx;
}

/** The reading in flight is sent, finishes and arms the gate once its own guard window has passed. */
function arm(fx: Fixture): Confirmation {
  fx.flush();
  fx.report(fx.reading(), 'finished');
  fx.scheduler.advanceBy(GUARD_MS - 1);
  expect(fx.current().state, 'inside the guard window').toBe('reading');
  fx.scheduler.advanceBy(1);
  const confirmation = fx.current();
  expect(confirmation.state, 'after the guard window').toBe('armed');
  return confirmation;
}

function armed(subject: ConfirmationSubject = DRAFT): { fx: Fixture; before: Confirmation } {
  const fx = fixture();
  fx.begin(subject);
  return { fx, before: arm(fx) };
}

/**
 * The caller has just been re-prompted, once: nothing was sent, the line and a new reading wait to be
 * said, and nothing else of the confirmation has changed.
 */
function expectReprompted(fx: Fixture, before: Confirmation): void {
  expect(fx.kinds()).not.toContain('consented');
  const now = fx.current();
  expect(now).toEqual({ ...before, state: 'reading', utteranceId: now.utteranceId });
  expect(now.utteranceId, 'a new utterance').not.toBe(before.utteranceId);
  const said = fx.texts().length;
  fx.flush();
  expect(fx.texts().slice(said)).toEqual([UNCERTAIN, READBACK]);
}

/** The new reading is not armed on before it has finished; then a fresh 1 consents, once. */
function expectFreshOneConsents(fx: Fixture): void {
  fx.scheduler.advanceBy(GUARD_MS * 2);
  expect(fx.gate.key('1'), 'before the new reading has finished').toBe('discarded');
  const confirmation = arm(fx);
  expect(fx.gate.key('1')).toBe('consented');
  expect(fx.gate.key('1'), 'one more 1').toBe('not-pending');
  expect(fx.effects).toEqual([
    {
      kind: 'consented',
      confirmation: { ...confirmation, state: 'consumed' },
      answer: 'finished',
    },
  ]);
  expect(fx.errors).toEqual([]);
}

const holdingTurn = (): Turn => ({
  id: TurnIdSchema.parse(1),
  signal: new AbortController().signal,
  isCurrent: () => true,
  act: (action) => {
    action();
    return true;
  },
});

describe('[T06] consent gate: a finish taken back once armed', () => {
  it.each(TAKEN_BACK.flatMap((answer) => ASKING_KEYS.map((key) => ({ answer, key }))))(
    '[T06] the tracker’s answer is now $answer: key $key sends nothing and has the readback read again, the old reading can never arm the gate, and a fresh 1 after the new one consents once',
    ({ answer, key }) => {
      const { fx, before } = armed();
      const old = fx.reading();
      fx.report(old, answer);
      expect(fx.gate.key(key)).toBe('reprompted');
      expectReprompted(fx, before);
      fx.report(old, 'finished');
      expectFreshOneConsents(fx);
    },
  );

  it.each(TAKEN_BACK)(
    '[T06] the answer becomes %s and the gate is not told: the 1 finds it all the same',
    (answer) => {
      const { fx, before } = armed();
      fx.know(fx.reading(), answer);
      expect(fx.gate.key('1')).toBe('reprompted');
      expectReprompted(fx, before);
      expectFreshOneConsents(fx);
    },
  );

  it.each(TAKEN_BACK)(
    '[T06] the answer becomes %s: until a key comes nothing is said, sent, ended or read again, and the confirmation stays as it was, through caller signals, a platform error and time',
    (answer) => {
      const { fx, before } = armed();
      const lines = fx.lines.length;
      fx.report(fx.reading(), answer);
      for (const signal of INTERRUPTION_SIGNALS) fx.gate.interrupted(signal);
      fx.gate.refused(fx.reading());
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 2);
      expect(fx.current()).toEqual(before);
      expect(fx.lines).toHaveLength(lines);
      expect(fx.effects).toEqual([]);
      expect(fx.gate.key('1')).toBe('reprompted');
      expectReprompted(fx, before);
    },
  );

  it.each(TAKEN_BACK)(
    '[T06] the answer becomes %s: 2 cancels as ever, and nothing is said or sent',
    (answer) => {
      const { fx, before } = armed();
      const lines = fx.lines.length;
      fx.report(fx.reading(), answer);
      expect(fx.gate.key('2')).toBe('cancelled');
      expect(fx.effects).toMatchObject([
        { kind: 'cancelled', confirmation: { ...before, state: 'cancelled' } },
      ]);
      expect(fx.lines).toHaveLength(lines);
      expect(fx.scheduler.pendingCount()).toBe(0);
      expect(fx.gate.key('1')).toBe('not-pending');
    },
  );

  it.each(TAKEN_BACK)(
    '[T06] the answer becomes %s: star is released as ever and changes nothing, and the 1 after it still sends nothing',
    (answer) => {
      const { fx, before } = armed();
      const lines = fx.lines.length;
      fx.report(fx.reading(), answer);
      expect(fx.gate.key('*')).toBe('released');
      expect(fx.current()).toEqual(before);
      expect(fx.lines).toHaveLength(lines);
      expect(fx.gate.key('1')).toBe('reprompted');
      expectReprompted(fx, before);
    },
  );

  it.each(TAKEN_BACK)(
    '[T06] an offer to withdraw, and the answer becomes %s: the 1 withdraws nothing, and a fresh 1 after the new reading withdraws once',
    (answer) => {
      const { fx, before } = armed(WITHDRAWAL);
      fx.report(fx.reading(), answer);
      expect(fx.gate.key('1')).toBe('reprompted');
      expectReprompted(fx, before);
      expectFreshOneConsents(fx);
      expect(fx.effects[0]?.confirmation.subject).toEqual(WITHDRAWAL);
    },
  );

  it('[T06] the new reading is taken back as well, time after time: each 1 sends nothing and has it read again, no reading counts as interrupted, and the first that stands can be confirmed', () => {
    const { fx, before } = armed();
    let last = before;
    for (const answer of [...TAKEN_BACK, ...TAKEN_BACK]) {
      fx.report(fx.reading(), answer);
      expect(fx.gate.key('1')).toBe('reprompted');
      expectReprompted(fx, last);
      last = arm(fx);
    }
    expect(last.interruptions).toBe(0);
    expect(fx.gate.key('1')).toBe('consented');
    expect(fx.effects).toMatchObject([{ kind: 'consented', answer: 'finished' }]);
  });

  /*
   * What counts is what the tracker says at the key, and it says that the readback finished; the guard
   * window after its finish has long passed. The tracker of a phone call never does this: an answer
   * it took back stays taken back.
   */
  it('[T06] a finish taken back and given again before the key stands: the 1 consents once', () => {
    const { fx } = armed();
    fx.report(fx.reading(), 'unknown');
    fx.scheduler.advanceBy(1_000);
    fx.report(fx.reading(), 'finished');
    expect(fx.gate.key('1')).toBe('consented');
    expect(fx.effects).toMatchObject([{ kind: 'consented', answer: 'finished' }]);
    expect(fx.gate.key('1')).toBe('not-pending');
  });
});

describe('[T06] consent gate: a finish taken back while the confirmation is held', () => {
  it.each(TAKEN_BACK)(
    '[T06] the answer becomes %s: the first 1 sends nothing and has the readback read again, which ends the hold, so the first 1 after the new reading consents',
    (answer) => {
      const { fx, before } = armed();
      fx.gate.heard(holdingTurn());
      fx.report(fx.reading(), answer);
      expect(fx.gate.key('1')).toBe('reprompted');
      expectReprompted(fx, before);
      arm(fx);
      expect(fx.gate.key('1')).toBe('consented');
      expect(fx.effects).toMatchObject([{ kind: 'consented', answer: 'finished' }]);
    },
  );
});

describe('[T06] consent gate: a finish taken back together with something else', () => {
  it.each(TAKEN_BACK)(
    '[T06] the time ran out as well, with the answer %s: the confirmation has expired, nothing is said or sent, also when the key comes before the timer',
    (answer) => {
      for (const timerFirst of [true, false]) {
        const { fx, before } = armed();
        const lines = fx.lines.length;
        fx.report(fx.reading(), answer);
        const left = before.expiresAt - fx.scheduler.now();
        if (timerFirst) fx.scheduler.advanceBy(left);
        else fx.clockAheadMs = left;
        expect(fx.gate.key('1')).toBe('not-pending');
        expect(fx.kinds()).toEqual(['expired']);
        expect(fx.lines).toHaveLength(lines);
      }
    },
  );

  it.each(TAKEN_BACK)(
    '[T06] the target changed as well, with the answer %s: the 1 has the readback read again, and the fresh 1 after it is stale and sends nothing',
    (answer) => {
      const { fx, before } = armed();
      fx.version = CHANGED;
      fx.report(fx.reading(), answer);
      expect(fx.gate.key('1')).toBe('reprompted');
      expectReprompted(fx, before);
      arm(fx);
      expect(fx.gate.key('1')).toBe('stale');
      expect(fx.kinds()).toEqual(['targetChanged']);
      expect(fx.gate.key('1')).toBe('not-pending');
    },
  );
});

describe('[T06] consent gate: a finish taken back while a 1 has the target read', () => {
  it.each(TAKEN_BACK)(
    '[T06] reading the target lets in the answer %s: that 1 sends nothing and has the readback read again, and a fresh 1 after the new reading consents once',
    (answer) => {
      for (const told of [true, false]) {
        const { fx, before } = armed();
        const old = fx.reading();
        let reads = 0;
        fx.onTargetRead = () => {
          reads += 1;
          if (reads > 1) return;
          if (told) fx.report(old, answer);
          else fx.know(old, answer);
        };
        expect(fx.gate.key('1')).toBe('reprompted');
        expect(reads, 'the target was read before the finish was in doubt').toBe(1);
        expectReprompted(fx, before);
        expectFreshOneConsents(fx);
      }
    },
  );

  it('[T06] the target turns out changed as well: the 1 is stale, and nothing is said or sent', () => {
    const { fx } = armed();
    const lines = fx.lines.length;
    fx.onTargetRead = () => {
      fx.version = CHANGED;
      fx.report(fx.reading(), 'unknown');
    };
    expect(fx.gate.key('1')).toBe('stale');
    expect(fx.kinds()).toEqual(['targetChanged']);
    expect(fx.lines).toHaveLength(lines);
  });

  it('[T06] the time runs out as well: the 1 is discarded, nothing is said or sent, and the confirmation expires', () => {
    const { fx, before } = armed();
    const lines = fx.lines.length;
    const left = before.expiresAt - fx.scheduler.now();
    fx.onTargetRead = () => {
      fx.clockAheadMs = left;
      fx.report(fx.reading(), 'unknown');
    };
    expect(fx.gate.key('1')).toBe('discarded');
    expect(fx.effects).toEqual([]);
    expect(fx.lines).toHaveLength(lines);
    fx.scheduler.advanceBy(left);
    expect(fx.kinds()).toEqual(['expired']);
  });

  it('[T06] the confirmation is ended or read again meanwhile: the 1 is discarded, and nothing is said for the doubt', () => {
    const ended = armed().fx;
    const old = ended.reading();
    const lines = ended.lines.length;
    ended.onTargetRead = () => {
      ended.gate.end('laneReset');
      ended.report(old, 'unknown');
    };
    expect(ended.gate.key('1')).toBe('discarded');
    expect(ended.kinds()).toEqual(['laneReset']);
    expect(ended.lines).toHaveLength(lines);

    const again = armed().fx;
    const first = again.reading();
    let pressed = false;
    again.onTargetRead = () => {
      if (pressed) return;
      pressed = true;
      expect(again.gate.key('7')).toBe('repeating');
      again.report(first, 'unknown');
    };
    expect(again.gate.key('1')).toBe('discarded');
    again.flush();
    expect(again.texts()).toEqual([READBACK, READBACK]);
    expectFreshOneConsents(again);
  });
});

/** A small deterministic generator, so that a failing walk can be run again from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('[T06] consent gate: seeded walks with finishes taken back at any time', () => {
  it('[T06] over keys, signals, words heard, answers of every kind, also while the target is read, and time: the tracker answers finished at every consent, and every other key on an armed gate whose finish was taken back is reprompted', () => {
    const answers: readonly Answering[] = [...TAKEN_BACK, 'finished', 'finished', 'finished'];
    const waits = [0, 1, GUARD_MS - 1, GUARD_MS, GUARD_MS, QUIET_MS, REPLAY_HOLD_LIMIT_MS];
    const seen = { consented: 0, reprompted: 0, letInByTarget: 0 };
    for (let seed = 1; seed <= 60; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const fx = fixture();
      /** Whether reading the target has just put the finish in doubt. */
      let letIn = false;
      fx.onTargetRead = () => {
        if (random() >= 0.3) return;
        fx.report(fx.reading(), pick(TAKEN_BACK));
        letIn = true;
      };
      for (let step = 0; step < 300; step += 1) {
        const where = `seed ${String(seed)}, step ${String(step)}`;
        if (fx.gate.pending() === null) fx.begin(random() < 0.5 ? DRAFT : WITHDRAWAL);
        fx.flush();
        const roll = random();
        if (roll < 0.35) {
          const key = random() < 0.6 ? '1' : pick(DTMF_KEYS);
          const before = fx.current();
          const doubt =
            before.state === 'armed' &&
            (before.utteranceId === null || fx.answering(before.utteranceId) !== 'finished');
          letIn = false;
          const result = fx.gate.key(key);
          if (doubt && key !== '2' && key !== '*') {
            expect(result, `${where}: key ${key}`).toBe('reprompted');
            seen.reprompted += 1;
          }
          if (letIn) {
            expect(result, `${where}: let in as the target was read`).toBe('reprompted');
            seen.letInByTarget += 1;
          }
        } else if (roll < 0.65) {
          const id = fx.current().utteranceId;
          const answer = pick(answers);
          const told = random() < 0.8;
          if (id !== null && told) fx.report(id, answer);
          else if (id !== null) fx.know(id, answer);
        } else if (roll < 0.7) {
          fx.gate.interrupted(pick(INTERRUPTION_SIGNALS));
        } else if (roll < 0.74) {
          fx.gate.heard(holdingTurn());
        } else {
          fx.scheduler.advanceBy(pick(waits));
        }
      }
      for (const { kind, answer } of fx.effects) {
        if (kind !== 'consented') continue;
        seen.consented += 1;
        expect(answer, `seed ${String(seed)}: the tracker's answer at a consent`).toBe('finished');
      }
      expect(fx.errors, `seed ${String(seed)}: errors in gate timers`).toEqual([]);
    }
    expect(seen.consented).toBeGreaterThan(0);
    expect(seen.reprompted).toBeGreaterThan(0);
    expect(seen.letInByTarget).toBeGreaterThan(0);
  });
});
