import {
  CallHandleSchema,
  DraftIdSchema,
  RequestIdSchema,
  VersionSchema,
  type Version,
} from '@hear-my-cart/contracts';
import type { Scheduler } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
} from '../playback/index.js';
import {
  INTERRUPTION_SIGNALS,
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationRequest,
  type InterruptionSignal,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type Turn,
  type Utterance,
  type UtteranceId,
} from '../types.js';
import { createTurnSerialiser } from '../turns/index.js';
import {
  MAX_REPLACED_PER_BEGIN,
  createConsentGate,
  createGate,
  type CallConsentGate,
} from './consent-gate.js';

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const DRAFT_LIFE_MS = 45_000;
const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const UNCERTAIN = 'Nothing was sent. I will read it again.';
const STOPPED = 'Nothing was sent. Press 7, 2 or the hash key.';
const NOT_COUNTED = 'Nothing was sent yet.';
const TOO_EARLY = 'That came too early.';
const PROMPTS = {
  consentUncertain: () => UNCERTAIN,
  answerNotCounted: () => NOT_COUNTED,
  answerTooEarly: () => TOO_EARLY,
  readbackStopped: () => STOPPED,
};

interface Said {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  cancelled: boolean;
  sent: boolean;
}

type Effect =
  | { readonly kind: 'consented'; readonly confirmation: Confirmation }
  | {
      readonly kind: 'ended';
      readonly confirmation: Confirmation;
      readonly reason: ConfirmationEndReason;
    };

interface Fixture {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly tracker: PlaybackTracker;
  readonly said: Said[];
  readonly effects: Effect[];
  readonly errors: unknown[];
  /** Every confirmation `begin` returned, nested calls included, in the order they returned. */
  readonly opened: Confirmation[];
  /** Runs inside every effect, after it is recorded: a way to call back into the gate. */
  hook: ((effect: Effect) => void) | null;
  /** The target's version as the register has it now; null when the target is gone. */
  version: Version | null;
  readonly request: (overrides?: Partial<ConfirmationRequest>) => ConfirmationRequest;
  /** Texts said and not cancelled, in order. */
  readonly texts: () => string[];
  /** Hands an utterance to the tracker as sent. */
  readonly send: (id: UtteranceId) => void;
  /** Sends the readback in flight and declares that it finished playing. */
  readonly playOut: () => void;
  /** The pending confirmation; fails the test when none is pending. */
  readonly current: () => Confirmation;
}

interface FixtureOptions {
  readonly tracker?: 'scripted' | 'fail-closed' | PlaybackTracker;
  readonly guardMs?: number;
  /** A scheduler that never runs a timer, to show what the clock alone decides. */
  readonly stuckTimers?: boolean;
  readonly effects?: Partial<{
    consented: (confirmation: Confirmation) => void;
    ended: (confirmation: Confirmation, reason: ConfirmationEndReason) => void;
  }>;
}

const VERSION = VersionSchema.parse(5);

function fixture(options: FixtureOptions = {}): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const tracker: PlaybackTracker =
    typeof options.tracker === 'object'
      ? options.tracker
      : options.tracker === 'fail-closed'
        ? createFailClosedPlaybackTracker()
        : createScriptedPlaybackTracker();
  const said: Said[] = [];
  const effects: Effect[] = [];
  const errors: unknown[] = [];
  const opened: Confirmation[] = [];
  let count = 0;
  const stuck: Scheduler = { schedule: () => ({ cancel: () => undefined }) };
  const effect = (happened: Effect): void => {
    effects.push(happened);
    fx.hook?.(happened);
  };

  const raw = createGate(
    {
      call: CallHandleSchema.parse('call-handle'),
      clock: scheduler,
      scheduler: options.stuckTimers === true ? stuck : scheduler,
      guardMs: options.guardMs ?? GUARD_MS,
      quietMs: QUIET_MS,
      tracker,
      speech: {
        say(utterance: Utterance): UtteranceId {
          count += 1;
          const id = `s${'x'.repeat(count)}` as UtteranceId;
          said.push({ id, utterance, cancelled: false, sent: false });
          return id;
        },
        cancel(id: UtteranceId): boolean {
          const entry = said.find((item) => item.id === id);
          if (entry === undefined || entry.sent || entry.cancelled) return false;
          entry.cancelled = true;
          return true;
        },
      },
      prompts: PROMPTS,
      effects: {
        consented: (confirmation) => {
          effect({ kind: 'consented', confirmation });
          options.effects?.consented?.(confirmation);
        },
        ended: (confirmation, reason) => {
          effect({ kind: 'ended', confirmation, reason });
          options.effects?.ended?.(confirmation, reason);
        },
      },
    },
    { reportError: (error) => errors.push(error) },
  );
  const gate: CallConsentGate = Object.freeze({
    ...raw,
    begin(request: ConfirmationRequest): Confirmation {
      const confirmation = raw.begin(request);
      opened.push(confirmation);
      return confirmation;
    },
  });

  const fx: Fixture = {
    gate,
    scheduler,
    tracker,
    said,
    effects,
    errors,
    opened,
    hook: null,
    version: VERSION,
    request: (overrides = {}) => ({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VERSION,
      currentTargetVersion: () => fx.version,
      readback: () => READBACK,
      expiresAt: scheduler.now() + DRAFT_LIFE_MS,
      ...overrides,
    }),
    texts: () => said.filter((item) => !item.cancelled).map((item) => item.utterance.render()),
    send(id) {
      const entry = said.find((item) => item.id === id);
      if (entry === undefined) throw new Error('unknown utterance');
      entry.sent = true;
      tracker.utteranceSent({
        id,
        priority: entry.utterance.priority,
        text: entry.utterance.render(),
        sentAt: scheduler.now(),
      });
    },
    playOut() {
      const id = fx.current().utteranceId;
      if (id === null) throw new Error('no readback in flight');
      fx.send(id);
      (tracker as ScriptedPlaybackTracker).finish(id);
    },
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing pending');
      return pending;
    },
  };
  return fx;
}

/** Opens a confirmation, plays its readback out and waits out the guard window. */
function armed(fx: Fixture, overrides: Partial<ConfirmationRequest> = {}): Confirmation {
  fx.gate.begin(fx.request(overrides));
  fx.playOut();
  fx.scheduler.advanceBy(GUARD_MS);
  const confirmation = fx.current();
  expect(confirmation.state).toBe('armed');
  return confirmation;
}

/**
 * One caller utterance, reported complete, interrupts the readback in flight; then the quiet
 * window after it passes.
 */
function interruptAndWait(fx: Fixture): void {
  fx.gate.interrupted('utteranceEnded');
  fx.scheduler.advanceBy(QUIET_MS);
}

const consents = (fx: Fixture) => fx.effects.filter((effect) => effect.kind === 'consented');

const endings = (fx: Fixture): string[] =>
  fx.effects.map((effect) => (effect.kind === 'ended' ? effect.reason : 'consented'));

/**
 * Ends what is still pending and lets every timer run, then checks that each confirmation `begin`
 * returned was reported exactly once, that nothing else was reported, and that no line said for
 * a confirmation is left waiting to be sent.
 */
function expectEachEndedOnce(fx: Fixture): void {
  fx.hook = null;
  fx.gate.end('callEnded');
  fx.scheduler.advanceBy(DRAFT_LIFE_MS * 2);
  expect(fx.gate.pending()).toBeNull();
  expect(fx.scheduler.pendingCount()).toBe(0);
  const ids = new Set(fx.opened.map((confirmation) => confirmation.id));
  for (const id of ids) {
    expect(fx.effects.filter((effect) => effect.confirmation.id === id)).toHaveLength(1);
  }
  for (const effect of fx.effects) expect(ids.has(effect.confirmation.id)).toBe(true);
  expect(fx.said.filter((item) => !item.sent && !item.cancelled)).toEqual([]);
}

/** A small deterministic generator, so that a failing walk can be run again from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** The ways a confirmation ends, each fired from a fresh start. */
const ENDINGS = [
  'consented',
  'replaced',
  'cancelled',
  'expired',
  'targetChanged',
  'paused',
  'callEnded',
] as const;

function fire(fx: Fixture, ending: (typeof ENDINGS)[number]): void {
  switch (ending) {
    case 'consented':
      armed(fx);
      expect(fx.gate.key('1')).toBe('consented');
      return;
    case 'replaced':
      fx.gate.begin(fx.request());
      fx.gate.begin(fx.request());
      return;
    case 'cancelled':
      armed(fx);
      expect(fx.gate.key('2')).toBe('cancelled');
      return;
    case 'expired':
      fx.gate.begin(fx.request());
      fx.scheduler.advanceBy(DRAFT_LIFE_MS);
      return;
    case 'targetChanged':
      armed(fx);
      fx.version = VersionSchema.parse(6);
      expect(fx.gate.key('1')).toBe('stale');
      return;
    case 'paused':
      fx.gate.begin(fx.request());
      fx.gate.end('paused');
      return;
    case 'callEnded':
      fx.gate.begin(fx.request());
      fx.gate.stop('ending');
      return;
  }
}

/** Sets `action` to run once, inside the first effect reported from now on. */
function once(fx: Fixture, action: () => void): void {
  let ran = false;
  fx.hook = () => {
    if (ran) return;
    ran = true;
    action();
  };
}

describe('[T06] consent gate: opening a confirmation', () => {
  it('[T06] begin says the readback at once and names it in the confirmation', () => {
    const fx = fixture();
    const confirmation = fx.gate.begin(fx.request());
    expect(confirmation).toMatchObject({
      call: 'call-handle',
      subject: { kind: 'draft', draftId: 'draft-a' },
      targetVersion: 5,
      state: 'reading',
      interruptions: 0,
      expiresAt: fx.scheduler.now() + DRAFT_LIFE_MS,
    });
    expect(confirmation.id).toMatch(/^c[a-z]+$/);
    expect(fx.said).toHaveLength(1);
    expect(fx.said[0]?.id).toBe(confirmation.utteranceId);
    expect(fx.said[0]?.utterance.priority).toBe('answer');
    expect(fx.said[0]?.utterance.coalesceKey).toBeUndefined();
    expect(fx.texts()).toEqual([READBACK]);
    expect(fx.gate.pending()).toEqual(confirmation);
  });

  it('[T06] confirmations are frozen snapshots that keep their id', () => {
    const fx = fixture();
    const first = fx.gate.begin(fx.request());
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.subject)).toBe(true);
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    const later = fx.current();
    expect(later.id).toBe(first.id);
    expect(first.state).toBe('reading');
    expect(later.state).toBe('armed');
  });

  it('[T06] nothing is pending before begin: every key is not the gate’s', () => {
    const fx = fixture();
    for (const key of ['1', '2', '7', '*', '#', '3'] as const) {
      expect(fx.gate.key(key)).toBe('not-pending');
    }
    expect(fx.effects).toEqual([]);
  });

  it('[T06] a request that has already expired opens nothing and reads nothing back', () => {
    const fx = fixture();
    const confirmation = fx.gate.begin(fx.request({ expiresAt: fx.scheduler.now() }));
    expect(confirmation.state).toBe('expired');
    expect(fx.said).toEqual([]);
    expect(fx.gate.pending()).toBeNull();
    expect(fx.effects).toEqual([{ kind: 'ended', confirmation, reason: 'expired' }]);
    expect(fx.gate.key('1')).toBe('not-pending');
  });

  it('[T06] refuses a request it cannot hold, before ending anything', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    const bad: unknown[] = [
      { ...fx.request(), subject: { kind: 'other' } },
      { ...fx.request(), targetVersion: -1 },
      { ...fx.request(), expiresAt: Number.NaN },
      { ...fx.request(), readback: 'text' },
    ];
    for (const request of bad) {
      expect(() => fx.gate.begin(request as ConfirmationRequest)).toThrow();
    }
    expect(fx.effects).toEqual([]);
    expect(fx.gate.pending()?.state).toBe('reading');
  });
});

describe('[T06] consent gate: arming and the one fresh consent', () => {
  it('[T06] a fresh 1 after the readback finished and the guard window consents once', () => {
    const fx = fixture();
    const confirmation = armed(fx);
    expect(fx.gate.key('1')).toBe('consented');
    expect(consents(fx)).toHaveLength(1);
    expect(fx.effects[0]).toEqual({
      kind: 'consented',
      confirmation: { ...confirmation, state: 'consumed' },
    });
    expect(fx.gate.pending()).toBeNull();
    expect(fx.gate.key('1')).toBe('not-pending');
    expect(consents(fx)).toHaveLength(1);
  });

  it('[T06] a 1 inside the guard window is discarded; at its end it consents', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS - 1);
    expect(fx.gate.key('1')).toBe('discarded');
    // The discarded key does not move the arming time.
    fx.scheduler.advanceBy(1);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] the clock is checked when a key arrives, not only by the timer', () => {
    const fx = fixture({ stuckTimers: true });
    fx.gate.begin(fx.request());
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS - 1);
    expect(fx.gate.key('1')).toBe('discarded');
    fx.scheduler.advanceBy(1);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] with no guard window, a key at the instant of the finish counts as armed', () => {
    const fx = fixture({ guardMs: 0 });
    fx.gate.begin(fx.request());
    fx.playOut();
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] keys other than 2 before the readback finished are discarded and never count later', () => {
    const fx = fixture();
    const { utteranceId } = fx.gate.begin(fx.request());
    // 2 cancels before arming too: see "2 cancels at any time" below.
    for (const key of ['1', '7', '0', '3', '#', '9'] as const) {
      expect(fx.gate.key(key)).toBe('discarded');
    }
    expect(fx.gate.key('*')).toBe('released');
    fx.send(utteranceId!);
    expect(fx.gate.key('1')).toBe('discarded');
    (fx.tracker as ScriptedPlaybackTracker).finish(utteranceId!);
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.effects).toEqual([]);
    expect(fx.current().state).toBe('armed');
  });

  it('[T06] buffered digits that arrive just after the finish are discarded', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.playOut();
    expect(fx.gate.key('1')).toBe('discarded');
    expect(fx.gate.key('1')).toBe('discarded');
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.effects).toEqual([]);
    expect(fx.gate.key('1')).toBe('consented');
    expect(consents(fx)).toHaveLength(1);
  });

  it('[T06] time alone never arms: sending the readback is not a finish', () => {
    const fx = fixture();
    const { utteranceId } = fx.gate.begin(fx.request());
    fx.send(utteranceId!);
    fx.scheduler.advanceBy(DRAFT_LIFE_MS - 1);
    expect(fx.current().state).toBe('reading');
    expect(fx.gate.key('1')).toBe('discarded');
    expect(consents(fx)).toEqual([]);
  });

  it('[T06] a finish reported for another utterance arms nothing', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.tracker.utteranceSent({
      id: 'other' as UtteranceId,
      priority: 'answer',
      text: 'x',
      sentAt: 0,
    });
    (fx.tracker as ScriptedPlaybackTracker).finish('other' as UtteranceId);
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('reading');
  });

  it('[T06] a withdrawal goes through the same gate', () => {
    const fx = fixture();
    const subject = { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') } as const;
    fx.gate.begin(fx.request({ subject }));
    expect(fx.gate.key('1')).toBe('discarded');
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.gate.key('1')).toBe('consented');
    expect(fx.effects[0]?.confirmation.subject).toEqual(subject);
  });
});

describe('[T06] consent gate: while armed', () => {
  it('[T06] 2 cancels', () => {
    const fx = fixture();
    const confirmation = armed(fx);
    expect(fx.gate.key('2')).toBe('cancelled');
    expect(fx.effects).toEqual([
      { kind: 'ended', confirmation: { ...confirmation, state: 'cancelled' }, reason: 'cancelled' },
    ]);
    expect(fx.gate.key('1')).toBe('not-pending');
  });

  it('[T06] keys other than 1, 2, 7 and star do nothing and are not hotkeys', () => {
    const fx = fixture();
    armed(fx);
    for (const key of ['0', '3', '4', '5', '6', '8', '9', '#'] as const) {
      expect(fx.gate.key(key)).toBe('ignored');
    }
    expect(fx.gate.key('*')).toBe('released');
    expect(fx.current().state).toBe('armed');
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] 7 reads the request again and the gate re-arms only after that finishes', () => {
    const fx = fixture();
    const before = armed(fx);
    expect(fx.gate.key('7')).toBe('repeating');
    const repeating = fx.current();
    expect(repeating.state).toBe('reading');
    expect(repeating.utteranceId).not.toBe(before.utteranceId);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    // 1 while the repeat plays is discarded.
    fx.send(repeating.utteranceId!);
    expect(fx.gate.key('1')).toBe('discarded');
    (fx.tracker as ScriptedPlaybackTracker).finish(repeating.utteranceId!);
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.gate.key('1')).toBe('consented');
    expect(consents(fx)).toHaveLength(1);
  });

  it('[T06] stays armed when speech comes in', () => {
    const fx = fixture();
    armed(fx);
    fx.gate.interrupted();
    fx.scheduler.advanceBy(QUIET_MS);
    expect(fx.current()).toMatchObject({ state: 'armed', interruptions: 0 });
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] a changed target makes 1 stale: nothing is sent', () => {
    const fx = fixture();
    armed(fx);
    fx.version = VersionSchema.parse(6);
    expect(fx.gate.key('1')).toBe('stale');
    expect(fx.effects).toMatchObject([{ kind: 'ended', reason: 'targetChanged' }]);
    expect(consents(fx)).toEqual([]);
    expect(fx.gate.key('1')).toBe('not-pending');
  });

  it('[T06] a target that is gone, or cannot be read, makes 1 stale', () => {
    const gone = fixture();
    armed(gone);
    gone.version = null;
    expect(gone.gate.key('1')).toBe('stale');

    const broken = fixture();
    armed(broken, {
      currentTargetVersion: () => {
        throw new Error('register unavailable');
      },
    });
    expect(broken.gate.key('1')).toBe('stale');
    expect(consents(broken)).toEqual([]);
  });
});

describe('[T06] consent gate: when playback cannot be confirmed', () => {
  it('[T06] with the fail-closed tracker the caller is re-prompted and the gate never arms', () => {
    const fx = fixture({ tracker: 'fail-closed' });
    const first = fx.gate.begin(fx.request());
    expect(fx.gate.key('1')).toBe('reprompted');
    const after = fx.current();
    expect(after.interruptions).toBe(0);
    expect(after.utteranceId).not.toBe(first.utteranceId);
    // The unsent readback was dropped; the uncertainty line and a new readback were said.
    expect(fx.texts()).toEqual([UNCERTAIN, READBACK]);
    expect(fx.said.slice(1).every((item) => item.utterance.priority === 'answer')).toBe(true);
    for (const key of ['1', '7', '#'] as const) {
      fx.scheduler.advanceBy(2_000);
      expect(fx.gate.key(key)).toBe('reprompted');
    }
    expect(fx.gate.key('*')).toBe('released');
    expect(fx.current().state).toBe('reading');
    expect(consents(fx)).toEqual([]);
    // 2 is not re-prompted: it cancels, and nothing more is said.
    const saidBefore = fx.said.length;
    fx.scheduler.advanceBy(2_000);
    expect(fx.gate.key('2')).toBe('cancelled');
    expect(fx.said).toHaveLength(saidBefore);
    expect(endings(fx)).toEqual(['cancelled']);
    expect(consents(fx)).toEqual([]);
  });

  it('[T06] the gate never re-prompts on its own', () => {
    const fx = fixture({ tracker: 'fail-closed' });
    fx.gate.begin(fx.request());
    fx.scheduler.advanceBy(DRAFT_LIFE_MS - 1);
    expect(fx.texts()).toEqual([READBACK]);
  });

  it('[T06] a readback already sent is not taken back when re-prompting', () => {
    const fx = fixture({ tracker: 'fail-closed' });
    const { utteranceId } = fx.gate.begin(fx.request());
    fx.send(utteranceId!);
    expect(fx.gate.key('1')).toBe('reprompted');
    expect(fx.texts()).toEqual([READBACK, UNCERTAIN, READBACK]);
  });

  it('[T06] seeded random walks of keys, speech, sends, time and new requests never arm the fail-closed gate', () => {
    const waits = [0, 1, GUARD_MS - 1, GUARD_MS, QUIET_MS, 5_000];
    const reasons = ['paused', 'replaced', 'targetChanged', 'laneReset'] as const;
    for (let seed = 1; seed <= 25; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const fx = fixture({ tracker: 'fail-closed' });
      fx.gate.begin(fx.request());
      for (let step = 0; step < 200; step += 1) {
        const roll = random();
        if (roll < 0.5) {
          fx.gate.key(pick(DTMF_KEYS));
        } else if (roll < 0.65) {
          fx.gate.interrupted();
        } else if (roll < 0.85) {
          fx.scheduler.advanceBy(pick(waits));
        } else if (roll < 0.92) {
          fx.gate.begin(fx.request());
        } else if (roll < 0.96) {
          const readback = fx.gate.pending()?.utteranceId;
          if (readback !== null && readback !== undefined) fx.send(readback);
        } else {
          fx.gate.end(pick(reasons));
        }
        expect(fx.gate.pending()?.state).not.toBe('armed');
      }
      expect(consents(fx)).toEqual([]);
      expectEachEndedOnce(fx);
    }
  });
});

describe('[T06] consent gate: interruptions and replays', () => {
  it('[T06] speech during the readback loses it at once and it is read again after the quiet window', () => {
    const fx = fixture();
    const first = fx.gate.begin(fx.request());
    fx.send(first.utteranceId!);
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 1 });
    // A finish for the lost readback arms nothing.
    (fx.tracker as ScriptedPlaybackTracker).finish(first.utteranceId!);
    fx.scheduler.advanceBy(QUIET_MS - 1);
    expect(fx.gate.key('1')).toBe('discarded');
    expect(fx.texts()).toEqual([READBACK]);
    fx.scheduler.advanceBy(1);
    const replay = fx.current();
    expect(replay.utteranceId).not.toBeNull();
    expect(replay.utteranceId).not.toBe(first.utteranceId);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    expect(fx.effects).toEqual([]);
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] an unsent readback that is interrupted is taken out of the queue', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.gate.interrupted();
    expect(fx.said[0]?.cancelled).toBe(true);
  });

  it('[T06] an interruption inside the guard window is an interruption of the readback', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS - 100);
    fx.gate.interrupted();
    fx.scheduler.advanceBy(100);
    expect(fx.current()).toMatchObject({ state: 'reading', interruptions: 1, utteranceId: null });
    expect(fx.gate.key('1')).toBe('discarded');
  });

  it('[T06] the tracker reporting the readback cut off counts the same way, once', () => {
    const fx = fixture();
    const { utteranceId } = fx.gate.begin(fx.request());
    fx.send(utteranceId!);
    (fx.tracker as ScriptedPlaybackTracker).interrupt(utteranceId!);
    fx.gate.interrupted();
    fx.gate.interrupted();
    expect(fx.current().interruptions).toBe(1);
  });

  it('[T06] more speech while no readback is in flight only starts the wait again', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(1_000);
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS - 1);
    expect(fx.texts()).toEqual([]);
    fx.scheduler.advanceBy(1);
    expect(fx.texts()).toEqual([READBACK]);
    expect(fx.current().interruptions).toBe(1);
  });

  it('[T06] after three interrupted readbacks the replays stop and the caller is told once', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    for (let count = 1; count <= MAX_INTERRUPTED_READBACKS; count += 1) {
      interruptAndWait(fx);
    }
    expect(fx.texts()).toEqual([STOPPED]);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
    // More speech says nothing more.
    interruptAndWait(fx);
    interruptAndWait(fx);
    expect(fx.texts()).toEqual([STOPPED]);
    expect(fx.current().interruptions).toBe(MAX_INTERRUPTED_READBACKS);
    expect(fx.effects).toEqual([]);
  });

  it('[T06] once the replays stopped: 2 cancels, hash and star are left to the flow, every other digit does nothing', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(fx);
    for (const key of ['1', '0', '3', '4', '5', '6', '8', '9'] as const) {
      expect(fx.gate.key(key)).toBe('discarded');
    }
    expect(fx.gate.key('#')).toBe('released');
    expect(fx.gate.key('*')).toBe('released');
    expect(fx.effects).toEqual([]);
    expect(fx.current().state).toBe('reading');
    expect(fx.gate.key('2')).toBe('cancelled');
    expect(fx.effects).toMatchObject([{ kind: 'ended', reason: 'cancelled' }]);
  });

  it('[T06] the replays count as stopped from the third interruption, before the line is said', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    interruptAndWait(fx);
    interruptAndWait(fx);
    fx.gate.interrupted();
    expect(fx.gate.key('1')).toBe('discarded');
    expect(fx.gate.key('5')).toBe('discarded');
    expect(fx.gate.key('#')).toBe('released');
    expect(fx.gate.key('7')).toBe('repeating');
    fx.scheduler.advanceBy(QUIET_MS);
    // The stopped line is never said: 7 read the request again and stopped the wait.
    expect(fx.texts()).toEqual([READBACK]);
    expect(fx.current().utteranceId).toBe(fx.said.at(-1)?.id);
  });

  it('[T06] 7 after the replays stopped reads it again, and a fresh 1 after that sends', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(fx);
    expect(fx.gate.key('7')).toBe('repeating');
    expect(fx.current().utteranceId).not.toBeNull();
    expect(fx.gate.key('1')).toBe('discarded');
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.gate.key('1')).toBe('consented');
    expect(consents(fx)).toHaveLength(1);
  });

  it('[T06] an interruption after that 7 counts again and stops the replays again', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(fx);
    // The stopped line goes out before the caller reacts to it.
    fx.send(fx.said.at(-1)!.id);
    fx.gate.key('7');
    interruptAndWait(fx);
    expect(fx.current()).toMatchObject({ interruptions: MAX_INTERRUPTED_READBACKS + 1 });
    expect(fx.texts()).toEqual([STOPPED, STOPPED]);
  });
});

/** Caller input as the gate hears it; `cutOff` is the tracker reporting the readback cut off. */
type CallerInput = InterruptionSignal | 'cutOff';

interface WorkedTime {
  readonly name: string;
  /** Each input, at a time in milliseconds after the readback was sent. */
  readonly inputs: readonly (readonly [number, CallerInput])[];
  /** When the readback is read again, in milliseconds after it was first sent. */
  readonly replayAt: number;
}

/**
 * When an interrupted readback is read again, with a quiet window of 1500 ms and a hold limit of
 * 5000 ms. An `interrupt` message and a partial prompt are both `speaking`; a final prompt is
 * `utteranceEnded`.
 */
const WORKED_TIMES: readonly WorkedTime[] = [
  { name: 'an interrupt at 1000 and nothing else', inputs: [[1_000, 'speaking']], replayAt: 6_000 },
  {
    name: 'an interrupt at 1000 and the final prompt at 3500',
    inputs: [
      [1_000, 'speaking'],
      [3_500, 'utteranceEnded'],
    ],
    replayAt: 5_000,
  },
  {
    name: 'the final prompt at 1000 only',
    inputs: [[1_000, 'utteranceEnded']],
    replayAt: 2_500,
  },
  {
    name: 'an interrupt at 1000, partial prompts at 1500 and 2000 and the final prompt at 2500',
    inputs: [
      [1_000, 'speaking'],
      [1_500, 'speaking'],
      [2_000, 'speaking'],
      [2_500, 'utteranceEnded'],
    ],
    replayAt: 4_000,
  },
  {
    name: 'the final prompt at 1000 and an interrupt at 1200',
    inputs: [
      [1_000, 'utteranceEnded'],
      [1_200, 'speaking'],
    ],
    replayAt: 6_200,
  },
  {
    name: 'the tracker reporting the readback cut off at 1000',
    inputs: [[1_000, 'cutOff']],
    replayAt: 6_000,
  },
];

/** Opens a confirmation and sends its readback. */
function sentReadback(fx: Fixture): { readonly readback: UtteranceId; readonly sentAt: number } {
  const { utteranceId } = fx.gate.begin(fx.request());
  if (utteranceId === null) throw new Error('no readback was said');
  fx.send(utteranceId);
  return { readback: utteranceId, sentAt: fx.scheduler.now() };
}

/** Hands one caller input to the gate, or to the tracker for a cut-off readback. */
function hear(fx: Fixture, input: CallerInput, readback: UtteranceId): void {
  if (input === 'cutOff') (fx.tracker as ScriptedPlaybackTracker).interrupt(readback);
  else fx.gate.interrupted(input);
}

/** A scripted tracker that can answer `interrupted` without telling its listeners. */
function quietlyCutOffTracker(): {
  readonly tracker: PlaybackTracker;
  readonly cutOff: Set<UtteranceId>;
} {
  const scripted = createScriptedPlaybackTracker();
  const cutOff = new Set<UtteranceId>();
  const tracker: PlaybackTracker = {
    variant: scripted.variant,
    utteranceSent: (utterance) => scripted.utteranceSent(utterance),
    observe: (message) => scripted.observe(message),
    answer: (id) => (cutOff.has(id) ? 'interrupted' : scripted.answer(id)),
    onChange: (listener) => scripted.onChange(listener),
    observedShapes: () => scripted.observedShapes(),
  };
  return { tracker, cutOff };
}

describe('[T06] consent gate: the replay waits for the end of the caller’s utterance', () => {
  it('[T06] the worked times assume a quiet window of 1500 ms and a hold limit of 5000 ms', () => {
    expect(QUIET_MS).toBe(1_500);
    expect(REPLAY_HOLD_LIMIT_MS).toBe(5_000);
  });

  it.each(WORKED_TIMES)(
    '[T06] $name: nothing is read before $replayAt ms, the readback is read again then, and it is one interrupted readback',
    ({ inputs, replayAt }) => {
      const fx = fixture();
      const { readback, sentAt } = sentReadback(fx);
      for (const [at, input] of inputs) {
        fx.scheduler.advanceTo(sentAt + at);
        hear(fx, input, readback);
        expect(fx.current()).toMatchObject({
          state: 'reading',
          utteranceId: null,
          interruptions: 1,
        });
        expect(fx.texts()).toEqual([READBACK]);
      }
      fx.scheduler.advanceTo(sentAt + replayAt - 1);
      expect(fx.texts()).toEqual([READBACK]);
      expect(fx.current().utteranceId).toBeNull();
      fx.scheduler.advanceTo(sentAt + replayAt);
      expect(fx.texts()).toEqual([READBACK, READBACK]);
      const replay = fx.current();
      expect(replay).toMatchObject({ state: 'reading', interruptions: 1 });
      expect(replay.utteranceId).toBe(fx.said.at(-1)?.id);
      expect(replay.utteranceId).not.toBe(readback);
      expect(fx.effects).toEqual([]);
    },
  );

  it.each(WORKED_TIMES)(
    '[T06] $name: a late finish of the lost readback arms nothing during the wait, and only the replay finished plus the guard window arms',
    ({ inputs, replayAt }) => {
      const fx = fixture();
      const scripted = fx.tracker as ScriptedPlaybackTracker;
      const { readback, sentAt } = sentReadback(fx);
      for (const [at, input] of inputs) {
        fx.scheduler.advanceTo(sentAt + at);
        hear(fx, input, readback);
      }
      // The tracker now says the lost readback finished; the guard window passes; 1 is pressed.
      scripted.finish(readback);
      fx.scheduler.advanceBy(GUARD_MS);
      expect(fx.gate.key('1')).toBe('discarded');
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null });
      fx.scheduler.advanceTo(sentAt + replayAt - 1);
      expect(fx.gate.key('1')).toBe('discarded');
      expect(fx.current().state).toBe('reading');
      // The replay is read; a 1 while it plays, and inside the guard window after it, is discarded.
      fx.scheduler.advanceTo(sentAt + replayAt);
      const replay = fx.current().utteranceId;
      expect(replay).not.toBeNull();
      expect(fx.gate.key('1')).toBe('discarded');
      fx.playOut();
      fx.scheduler.advanceBy(GUARD_MS - 1);
      expect(fx.gate.key('1')).toBe('discarded');
      expect(consents(fx)).toEqual([]);
      fx.scheduler.advanceBy(1);
      expect(fx.current()).toMatchObject({ state: 'armed', utteranceId: replay });
      expect(fx.gate.key('1')).toBe('consented');
      expect(consents(fx)).toHaveLength(1);
    },
  );

  it('[T06] one utterance reported as an interrupt and later as a final prompt counts once, even when the final prompt comes after the quiet window', () => {
    const fx = fixture();
    const { sentAt } = sentReadback(fx);
    fx.scheduler.advanceTo(sentAt + 1_200);
    fx.gate.interrupted('speaking');
    // Later than the quiet window after the interrupt: the caller was still speaking.
    fx.scheduler.advanceTo(sentAt + 4_000);
    expect(fx.texts()).toEqual([READBACK]);
    fx.gate.interrupted('utteranceEnded');
    expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 1 });
    fx.scheduler.advanceTo(sentAt + 4_000 + QUIET_MS - 1);
    expect(fx.texts()).toEqual([READBACK]);
    fx.scheduler.advanceBy(1);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    expect(fx.current()).toMatchObject({ state: 'reading', interruptions: 1 });
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] three utterances, each an interrupt and then a final prompt, reach the stopped line', () => {
    const fx = fixture();
    sentReadback(fx);
    for (let utterance = 1; utterance <= MAX_INTERRUPTED_READBACKS; utterance += 1) {
      fx.scheduler.advanceBy(1_000);
      fx.gate.interrupted('speaking');
      fx.scheduler.advanceBy(2_000);
      fx.gate.interrupted('utteranceEnded');
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: utterance });
      fx.scheduler.advanceBy(QUIET_MS);
      // Each replay goes out before the next utterance starts.
      const latest = fx.said.at(-1);
      if (latest !== undefined && !latest.sent) fx.send(latest.id);
    }
    expect(fx.texts()).toEqual([READBACK, READBACK, READBACK, STOPPED]);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
    // The stopped line is said once; more speech reads nothing.
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.texts()).toEqual([READBACK, READBACK, READBACK, STOPPED]);
    expect(fx.effects).toEqual([]);
  });

  it('[T06] a signal while no readback is in flight is not another interruption; it starts the wait again for its own length', () => {
    const fx = fixture();
    const { sentAt } = sentReadback(fx);
    fx.scheduler.advanceTo(sentAt + 1_000);
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceTo(sentAt + 2_000);
    fx.gate.interrupted('speaking');
    expect(fx.current().interruptions).toBe(1);
    // The quiet window after the final prompt has passed, but the caller spoke again.
    fx.scheduler.advanceTo(sentAt + 2_000 + REPLAY_HOLD_LIMIT_MS - 1);
    expect(fx.texts()).toEqual([READBACK]);
    fx.scheduler.advanceBy(1);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    expect(fx.current()).toMatchObject({ state: 'reading', interruptions: 1 });
  });

  it('[T06] an armed confirmation ignores both signals: it stays armed, nothing is counted and nothing is read again', () => {
    const fx = fixture();
    armed(fx);
    fx.gate.interrupted('speaking');
    fx.gate.interrupted('utteranceEnded');
    fx.gate.interrupted();
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.current()).toMatchObject({ state: 'armed', interruptions: 0 });
    expect(fx.texts()).toEqual([READBACK]);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] no signal, or one the gate does not know, is read as the caller still speaking', () => {
    for (const signal of [undefined, 'shouting' as InterruptionSignal]) {
      const fx = fixture();
      const { sentAt } = sentReadback(fx);
      fx.gate.interrupted(signal);
      expect(fx.current().interruptions).toBe(1);
      fx.scheduler.advanceTo(sentAt + REPLAY_HOLD_LIMIT_MS - 1);
      expect(fx.texts()).toEqual([READBACK]);
      fx.scheduler.advanceBy(1);
      expect(fx.texts()).toEqual([READBACK, READBACK]);
    }
  });

  it('[T06] a quiet window longer than the hold limit is the wait after speaking too', () => {
    const scheduler = createFakeScheduler(0);
    const said: string[] = [];
    const gate = createGate({
      call: CallHandleSchema.parse('call-handle'),
      clock: scheduler,
      scheduler,
      guardMs: GUARD_MS,
      quietMs: REPLAY_HOLD_LIMIT_MS + 1_000,
      tracker: createScriptedPlaybackTracker(),
      speech: {
        say: (utterance) => {
          said.push(utterance.render());
          return `s${'x'.repeat(said.length)}` as UtteranceId;
        },
        cancel: () => false,
      },
      prompts: PROMPTS,
      effects: { consented: () => undefined, ended: () => undefined },
    });
    gate.begin({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VERSION,
      currentTargetVersion: () => VERSION,
      readback: () => READBACK,
      expiresAt: DRAFT_LIFE_MS,
    });
    gate.interrupted('speaking');
    scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS + 999);
    expect(said).toEqual([READBACK]);
    scheduler.advanceBy(1);
    expect(said).toEqual([READBACK, READBACK]);
  });

  it('[T06] a key that finds the readback cut off loses it as the caller still speaking, and is discarded', () => {
    const { tracker, cutOff } = quietlyCutOffTracker();
    const fx = fixture({ tracker });
    const { readback, sentAt } = sentReadback(fx);
    fx.scheduler.advanceTo(sentAt + 1_000);
    cutOff.add(readback);
    expect(fx.gate.key('1')).toBe('discarded');
    expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 1 });
    fx.scheduler.advanceTo(sentAt + 1_000 + REPLAY_HOLD_LIMIT_MS - 1);
    expect(fx.texts()).toEqual([READBACK]);
    fx.scheduler.advanceBy(1);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    expect(fx.current().interruptions).toBe(1);
  });

  it('[T06] keys other than 2 during the wait are discarded, 7 included, star is released, and none moves the replay', () => {
    const fx = fixture();
    const { sentAt } = sentReadback(fx);
    fx.scheduler.advanceTo(sentAt + 1_000);
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceTo(sentAt + 3_000);
    // 2 cancels during the wait: see "2 cancels at any time" below.
    for (const key of DTMF_KEYS.filter((pressed) => pressed !== '2')) {
      expect(fx.gate.key(key)).toBe(key === '*' ? 'released' : 'discarded');
    }
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 1 });
    fx.scheduler.advanceTo(sentAt + 6_000 - 1);
    expect(fx.texts()).toEqual([READBACK]);
    fx.scheduler.advanceBy(1);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    expect(fx.effects).toEqual([]);
  });

  it('[T06] seeded random walks of signals, keys, playback reports and time: consent only ever comes from a 1 while armed, and arming only from a finish plus the guard window', () => {
    const signals = [undefined, 'speaking', 'utteranceEnded', 'shouting'] as const;
    const waits = [
      0,
      1,
      GUARD_MS - 1,
      GUARD_MS,
      QUIET_MS - 1,
      QUIET_MS,
      REPLAY_HOLD_LIMIT_MS - 1,
      REPLAY_HOLD_LIMIT_MS,
    ];
    const reasons = ['paused', 'targetChanged', 'laneReset'] as const;
    let consented = 0;
    let armings = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const fx = fixture();
      const scripted = fx.tracker as ScriptedPlaybackTracker;
      const sent: UtteranceId[] = [];
      /** When the tracker first reported each utterance finished. */
      const finishedAt = new Map<UtteranceId, number>();
      const seenArmed = new Set<string>();
      fx.gate.begin(fx.request());
      for (let step = 0; step < 300; step += 1) {
        const roll = random();
        if (roll < 0.3) {
          const key = pick(DTMF_KEYS);
          const before = fx.gate.pending();
          const count = consents(fx).length;
          const result = fx.gate.key(key);
          if (consents(fx).length > count) {
            consented += 1;
            expect(before?.state).toBe('armed');
            expect(key).toBe('1');
            expect(result).toBe('consented');
          } else {
            expect(result).not.toBe('consented');
          }
        } else if (roll < 0.45) {
          fx.gate.interrupted(pick(signals) as InterruptionSignal | undefined);
        } else if (roll < 0.65) {
          fx.scheduler.advanceBy(pick(waits));
        } else if (roll < 0.75) {
          const said = fx.said.filter((item) => !item.sent && !item.cancelled);
          if (said.length > 0) {
            const next = pick(said);
            fx.send(next.id);
            sent.push(next.id);
          }
        } else if (roll < 0.87) {
          // The tracker says a sent utterance finished: the readback in flight, or any other.
          const inFlight = fx.gate.pending()?.utteranceId;
          const id =
            inFlight !== null && inFlight !== undefined && sent.includes(inFlight) && random() < 0.6
              ? inFlight
              : sent.length > 0
                ? pick(sent)
                : null;
          if (id !== null) {
            if (!finishedAt.has(id)) finishedAt.set(id, fx.scheduler.now());
            scripted.finish(id);
          }
        } else if (roll < 0.93) {
          if (sent.length > 0) scripted.interrupt(pick(sent));
        } else if (roll < 0.97) {
          fx.gate.begin(fx.request());
        } else {
          fx.gate.end(pick(reasons));
        }
        const after = fx.gate.pending();
        if (after?.state === 'armed') {
          const id = after.utteranceId;
          expect(id).not.toBeNull();
          const armedBy = `${after.id}:${String(id)}`;
          if (!seenArmed.has(armedBy)) {
            // Newly armed: by a readback the tracker says finished, a guard window ago or more.
            seenArmed.add(armedBy);
            armings += 1;
            expect(fx.tracker.answer(id!)).toBe('finished');
            expect(fx.scheduler.now()).toBeGreaterThanOrEqual(finishedAt.get(id!)! + GUARD_MS);
          }
        }
      }
      expectEachEndedOnce(fx);
    }
    // The walks did reach the armed state and consent, so the checks above were exercised.
    expect(armings).toBeGreaterThan(0);
    expect(consented).toBeGreaterThan(0);
  });
});

describe('[T06] consent gate: expiry', () => {
  it('[T06] an armed 1 just before expiry consents', () => {
    const fx = fixture();
    const confirmation = armed(fx);
    fx.scheduler.advanceTo(confirmation.expiresAt - 1);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] at expiry the confirmation ends and a later 1 is not the gate’s', () => {
    const fx = fixture();
    const confirmation = armed(fx);
    fx.scheduler.advanceTo(confirmation.expiresAt);
    expect(fx.effects).toEqual([
      { kind: 'ended', confirmation: { ...confirmation, state: 'expired' }, reason: 'expired' },
    ]);
    expect(fx.gate.pending()).toBeNull();
    expect(fx.gate.key('1')).toBe('not-pending');
    expect(consents(fx)).toEqual([]);
  });

  it('[T06] the clock decides expiry when a key arrives, even if the timer has not run', () => {
    const fx = fixture({ stuckTimers: true });
    fx.gate.begin(fx.request());
    fx.playOut();
    fx.scheduler.advanceBy(DRAFT_LIFE_MS);
    expect(fx.gate.key('1')).toBe('not-pending');
    expect(fx.effects).toMatchObject([{ kind: 'ended', reason: 'expired' }]);
  });

  it('[T06] expiry runs while reading, while waiting to replay and after the replays stopped', () => {
    const reading = fixture();
    reading.gate.begin(reading.request());
    reading.scheduler.advanceBy(DRAFT_LIFE_MS);
    expect(reading.effects).toMatchObject([{ kind: 'ended', reason: 'expired' }]);

    const waiting = fixture();
    waiting.gate.begin(waiting.request({ expiresAt: waiting.scheduler.now() + 1_000 }));
    waiting.gate.interrupted();
    waiting.scheduler.advanceBy(QUIET_MS);
    expect(waiting.effects).toMatchObject([{ kind: 'ended', reason: 'expired' }]);
    expect(waiting.texts()).toEqual([]);

    const stopped = fixture();
    stopped.gate.begin(stopped.request());
    for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(stopped);
    stopped.scheduler.advanceBy(DRAFT_LIFE_MS);
    expect(stopped.effects).toMatchObject([{ kind: 'ended', reason: 'expired' }]);
  });

  it('[T06] a fresh readback can follow an expiry', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.scheduler.advanceBy(DRAFT_LIFE_MS);
    armed(fx);
    expect(fx.gate.key('1')).toBe('consented');
  });
});

describe('[T06] consent gate: ending', () => {
  it('[T06] a new confirmation replaces the pending one, which ends first', () => {
    const fx = fixture();
    const old = fx.gate.begin(fx.request());
    const replacement = fx.gate.begin(fx.request());
    expect(replacement.id).not.toBe(old.id);
    expect(fx.effects).toEqual([
      { kind: 'ended', confirmation: { ...old, state: 'cancelled' }, reason: 'replaced' },
    ]);
    // The old readback had not been sent: it is dropped.
    expect(fx.said[0]?.cancelled).toBe(true);
    expect(fx.current().id).toBe(replacement.id);
  });

  it('[T06] a replacement during the wait after an interruption ends the old one too', () => {
    const fx = fixture();
    const old = fx.gate.begin(fx.request());
    fx.gate.interrupted();
    fx.gate.begin(fx.request());
    expect(fx.effects).toMatchObject([{ kind: 'ended', reason: 'replaced' }]);
    expect(fx.effects[0]?.confirmation.id).toBe(old.id);
    fx.scheduler.advanceBy(QUIET_MS);
    // Only the new readback was said: the old wait was stopped.
    expect(fx.texts()).toEqual([READBACK]);
  });

  it('[T06] end ends the pending confirmation once, for the reason given', () => {
    for (const reason of [
      'paused',
      'replaced',
      'targetChanged',
      'callEnded',
      'laneReset',
    ] as const) {
      const fx = fixture();
      fx.gate.begin(fx.request());
      fx.gate.end(reason);
      fx.gate.end(reason);
      expect(fx.effects).toMatchObject([{ kind: 'ended', reason }]);
      expect(fx.gate.pending()).toBeNull();
      expect(fx.scheduler.pendingCount()).toBe(0);
      expect(fx.said[0]?.cancelled).toBe(true);
    }
  });

  it('[T06] end with nothing pending does nothing; expiry, the gate’s own reason, is refused', () => {
    const fx = fixture();
    fx.gate.end('paused');
    fx.gate.end('cancelled');
    expect(fx.effects).toEqual([]);
    expect(() => fx.gate.end('expired' as 'paused')).toThrow(TypeError);
  });

  it('[T06] a consented confirmation is never also ended', () => {
    const fx = fixture();
    armed(fx);
    fx.gate.key('1');
    fx.gate.end('callEnded');
    fx.scheduler.advanceBy(DRAFT_LIFE_MS);
    expect(fx.effects.map((effect) => effect.kind)).toEqual(['consented']);
  });

  it('[T06] ending stops every gate timer and drops the unsent gate lines', () => {
    const fx = fixture({ tracker: 'fail-closed' });
    fx.gate.begin(fx.request());
    fx.gate.key('1');
    fx.gate.end('paused');
    expect(fx.said.every((item) => item.cancelled)).toBe(true);
    expect(fx.scheduler.pendingCount()).toBe(0);
  });

  it('[T06] an effect that throws cannot let the confirmation consent again', () => {
    const fx = fixture({
      effects: {
        consented: () => {
          throw new Error('flow failed');
        },
      },
    });
    armed(fx);
    expect(() => fx.gate.key('1')).toThrow('flow failed');
    expect(fx.gate.pending()).toBeNull();
    expect(fx.gate.key('1')).toBe('not-pending');
    expect(consents(fx)).toHaveLength(1);
  });

  it('[T06] an effect that throws inside a timer is reported, not thrown', () => {
    const fx = fixture({
      effects: {
        ended: () => {
          throw new Error('flow failed');
        },
      },
    });
    fx.gate.begin(fx.request());
    expect(() => fx.scheduler.advanceBy(DRAFT_LIFE_MS)).not.toThrow();
    expect(fx.errors).toHaveLength(1);
    expect(fx.gate.pending()).toBeNull();
  });

  it('[T06] the exported factory builds the same gate', () => {
    const scheduler = createFakeScheduler(0);
    const gate = createConsentGate({
      call: CallHandleSchema.parse('call-handle'),
      clock: scheduler,
      scheduler,
      guardMs: GUARD_MS,
      quietMs: QUIET_MS,
      tracker: createFailClosedPlaybackTracker(),
      speech: { say: () => 'ua' as UtteranceId, cancel: () => false },
      prompts: PROMPTS,
      effects: { consented: () => undefined, ended: () => undefined },
    });
    expect(gate.key('1')).toBe('not-pending');
    expect(() =>
      createConsentGate({
        call: CallHandleSchema.parse('call-handle'),
        clock: scheduler,
        scheduler,
        guardMs: -1,
        quietMs: QUIET_MS,
        tracker: createFailClosedPlaybackTracker(),
        speech: { say: () => 'ua' as UtteranceId, cancel: () => false },
        prompts: PROMPTS,
        effects: { consented: () => undefined, ended: () => undefined },
      }),
    ).toThrow(RangeError);
  });
});

describe('[T06] consent gate: a call flow ends a pending confirmation as cancelled', () => {
  /*
   * Once the replays have stopped the gate leaves `#` to the call, and opening the keypad menu
   * ends the pending confirmation as cancelled, the same as a 2: nothing is sent or withdrawn.
   */

  const WITHDRAWAL = {
    subject: { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') },
  } as const;

  const SUBJECTS = [
    ['a draft confirmation', {}],
    ['a withdraw offer', WITHDRAWAL],
  ] as const;

  /** Puts a fresh confirmation of the subject into each state a flow may find it in. */
  const STATES: readonly (readonly [
    string,
    (fx: Fixture, request: ConfirmationRequest) => void,
  ])[] = [
    [
      'its readback waiting to be sent',
      (fx, request) => {
        fx.gate.begin(request);
      },
    ],
    [
      'its readback playing',
      (fx, request) => {
        fx.gate.begin(request);
        fx.send(fx.current().utteranceId!);
      },
    ],
    [
      'its readback finished, in the guard window',
      (fx, request) => {
        fx.gate.begin(request);
        fx.playOut();
        fx.scheduler.advanceBy(GUARD_MS / 2);
      },
    ],
    [
      'armed',
      (fx, request) => {
        fx.gate.begin(request);
        fx.playOut();
        fx.scheduler.advanceBy(GUARD_MS);
        expect(fx.current().state).toBe('armed');
      },
    ],
    [
      'waiting to read its readback again after an interruption',
      (fx, request) => {
        fx.gate.begin(request);
        fx.gate.interrupted('speaking');
      },
    ],
    [
      'after the replays stopped',
      (fx, request) => {
        fx.gate.begin(request);
        for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(fx);
        // The interrupted readbacks were never sent, so they were dropped: the stopped line is left.
        expect(fx.texts()).toEqual([STOPPED]);
        expect(fx.current()).toMatchObject({
          utteranceId: null,
          interruptions: MAX_INTERRUPTED_READBACKS,
        });
      },
    ],
  ];

  for (const [subject, overrides] of SUBJECTS) {
    for (const [state, into] of STATES) {
      it(`[T06] ${subject} ${state} ends as cancelled once when the flow ends it, with no consent, and a later 1 is not the gate’s`, () => {
        const fx = fixture();
        into(fx, fx.request(overrides));
        const before = fx.current();

        fx.gate.end('cancelled');
        fx.gate.end('cancelled');
        expect(fx.effects).toEqual([
          { kind: 'ended', confirmation: { ...before, state: 'cancelled' }, reason: 'cancelled' },
        ]);
        expect(fx.effects[0]?.confirmation.subject).toEqual(fx.request(overrides).subject);
        expect(fx.gate.pending()).toBeNull();
        // Every timer of the gate stopped, and nothing said for it is left waiting to be sent.
        expect(fx.scheduler.pendingCount()).toBe(0);
        expect(fx.said.filter((item) => !item.sent && !item.cancelled)).toEqual([]);

        const heard = fx.texts();
        expect(fx.gate.key('1')).toBe('not-pending');
        expect(fx.gate.key('7')).toBe('not-pending');
        fx.scheduler.advanceBy(DRAFT_LIFE_MS * 2);
        expect(fx.texts()).toEqual(heard);
        expect(fx.effects).toHaveLength(1);
        expect(consents(fx)).toEqual([]);
      });
    }
  }

  it('[T06] after the replays stopped the gate leaves # to the call, and once the flow ends the confirmation as cancelled nothing it read can be consented to', () => {
    for (const [, overrides] of SUBJECTS) {
      const fx = fixture();
      const opened = fx.gate.begin(fx.request(overrides));
      for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(fx);
      expect(fx.gate.key('1')).toBe('discarded');
      expect(fx.gate.key('#')).toBe('released');
      expect(fx.current().id).toBe(opened.id);

      fx.gate.end('cancelled');
      expect(endings(fx)).toEqual(['cancelled']);
      expect(fx.effects[0]?.confirmation).toMatchObject({ id: opened.id, state: 'cancelled' });
      for (const key of ['1', '7', '2', '#'] as const) {
        expect(fx.gate.key(key)).toBe('not-pending');
      }
      expect(consents(fx)).toEqual([]);
      expectEachEndedOnce(fx);
    }
  });

  it('[T06] a confirmation opened after one was ended as cancelled is fresh: it arms only after its own readback, and its 1 consents once', () => {
    const fx = fixture();
    const first = armed(fx);
    fx.gate.end('cancelled');
    const second = fx.gate.begin(fx.request());
    expect(second.id).not.toBe(first.id);
    expect(fx.gate.key('1')).toBe('discarded');
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.gate.key('1')).toBe('consented');
    expect(consents(fx).map((effect) => effect.confirmation.id)).toEqual([second.id]);
    expect(endings(fx)).toEqual(['cancelled', 'consented']);
  });

  it('[T06] a consented confirmation is never also ended as cancelled', () => {
    const fx = fixture();
    armed(fx);
    expect(fx.gate.key('1')).toBe('consented');
    fx.gate.end('cancelled');
    expect(fx.effects.map((effect) => effect.kind)).toEqual(['consented']);
  });

  it('[T06] end(expired) from outside is still refused with the same TypeError, and changes nothing', () => {
    for (const [, overrides] of SUBJECTS) {
      const fx = fixture();
      armed(fx, overrides);
      const before = fx.current();
      const expire = (): void => fx.gate.end('expired' as 'cancelled');
      expect(expire).toThrow(TypeError);
      expect(expire).toThrow('That is not a reason a confirmation can be ended for from outside.');
      expect(fx.current()).toEqual(before);
      expect(fx.effects).toEqual([]);
      expect(fx.gate.key('1')).toBe('consented');
    }
  });

  it('[T06] seeded random walks that end confirmations as cancelled from outside: each ending is reported once, as cancelled, and an ended confirmation never consents', () => {
    const waits = [0, 1, GUARD_MS - 1, GUARD_MS, QUIET_MS, REPLAY_HOLD_LIMIT_MS];
    let armedEnds = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const fx = fixture();
      const scripted = fx.tracker as ScriptedPlaybackTracker;
      const endedByFlow = new Set<string>();
      fx.gate.begin(fx.request(random() < 0.5 ? {} : WITHDRAWAL));
      for (let step = 0; step < 300; step += 1) {
        const roll = random();
        if (roll < 0.3) {
          fx.gate.key(pick(DTMF_KEYS));
        } else if (roll < 0.45) {
          fx.gate.interrupted(pick(INTERRUPTION_SIGNALS));
        } else if (roll < 0.65) {
          fx.scheduler.advanceBy(pick(waits));
        } else if (roll < 0.85) {
          const readback = fx.gate.pending()?.utteranceId;
          if (readback !== null && readback !== undefined) {
            fx.send(readback);
            if (random() < 0.8) scripted.finish(readback);
          }
        } else if (roll < 0.92) {
          fx.gate.begin(fx.request(random() < 0.5 ? {} : WITHDRAWAL));
        } else {
          const before = fx.gate.pending();
          const count = fx.effects.length;
          fx.gate.end('cancelled');
          if (before === null) {
            expect(fx.effects).toHaveLength(count);
          } else {
            if (before.state === 'armed') armedEnds += 1;
            endedByFlow.add(before.id);
            expect(fx.effects.slice(count)).toEqual([
              {
                kind: 'ended',
                confirmation: { ...before, state: 'cancelled' },
                reason: 'cancelled',
              },
            ]);
            expect(fx.gate.pending()).toBeNull();
          }
        }
      }
      for (const effect of consents(fx)) {
        expect(endedByFlow.has(effect.confirmation.id)).toBe(false);
      }
      expectEachEndedOnce(fx);
    }
    // The walks did end armed confirmations, so the checks above reached that state.
    expect(armedEnds).toBeGreaterThan(0);
  });
});

describe('[T06] consent gate: calling back into the gate from an effect', () => {
  it('[T06] a begin from inside the replaced effect is replaced too, before the new request opens', () => {
    const fx = fixture();
    const first = fx.gate.begin(fx.request({ readback: () => 'READBACK A' }));
    const nested: Confirmation[] = [];
    once(fx, () => {
      nested.push(fx.gate.begin(fx.request({ readback: () => 'READBACK C' })));
    });
    const latest = fx.gate.begin(fx.request({ readback: () => 'READBACK B' }));
    expect(nested).toHaveLength(1);
    expect(fx.effects.map((effect) => effect.confirmation.id)).toEqual([first.id, nested[0]?.id]);
    expect(endings(fx)).toEqual(['replaced', 'replaced']);
    expect(fx.current().id).toBe(latest.id);
    // The readbacks of the first and the nested confirmation were dropped before being sent.
    expect(fx.texts()).toEqual(['READBACK B']);
    expectEachEndedOnce(fx);
  });

  it('[T06] begins from inside every replaced effect stop at a bound, and each confirmation still ends once', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.hook = (effect) => {
      if (effect.kind === 'ended' && effect.reason === 'replaced') fx.gate.begin(fx.request());
    };
    expect(() => fx.gate.begin(fx.request({ readback: () => 'READBACK B' }))).toThrow(
      'Confirmations kept being opened',
    );
    expect(endings(fx)).toEqual(Array<string>(MAX_REPLACED_PER_BEGIN).fill('replaced'));
    expect(fx.said.map((item) => item.utterance.render())).not.toContain('READBACK B');
    // The last confirmation opened from inside an effect is still pending, and ends normally.
    expect(fx.gate.pending()?.state).toBe('reading');
    expectEachEndedOnce(fx);
  });

  it('[T06] a begin from inside any effect opens a confirmation that ends exactly once', () => {
    for (const ending of ENDINGS) {
      const fx = fixture();
      const nested: Confirmation[] = [];
      once(fx, () => nested.push(fx.gate.begin(fx.request({ readback: () => 'NESTED' }))));
      fire(fx, ending);
      expect(nested).toHaveLength(1);
      expect(consents(fx)).toHaveLength(ending === 'consented' ? 1 : 0);
      expectEachEndedOnce(fx);
    }
  });

  it('[T06] an end from inside any effect ends nothing more', () => {
    for (const ending of ENDINGS) {
      const fx = fixture();
      once(fx, () => fx.gate.end('laneReset'));
      fire(fx, ending);
      expect(endings(fx)).not.toContain('laneReset');
      expect(fx.effects).toHaveLength(1);
      expectEachEndedOnce(fx);
    }
  });

  it('[T06] a key from inside any effect is not the gate’s and consents to nothing', () => {
    for (const ending of ENDINGS) {
      const fx = fixture();
      const results: string[] = [];
      once(fx, () => results.push(fx.gate.key('1')));
      fire(fx, ending);
      expect(results).toEqual(['not-pending']);
      expect(consents(fx)).toHaveLength(ending === 'consented' ? 1 : 0);
      expectEachEndedOnce(fx);
    }
  });

  it('[T06] an interruption from inside any effect changes nothing', () => {
    for (const ending of ENDINGS) {
      const fx = fixture();
      once(fx, () => fx.gate.interrupted());
      fire(fx, ending);
      const heard = fx.texts();
      fx.scheduler.advanceBy(QUIET_MS);
      expect(fx.texts()).toEqual(heard);
      expect(fx.gate.pending()?.interruptions ?? 0).toBe(0);
      expectEachEndedOnce(fx);
    }
  });

  it('[T06] a 1 whose target read ends, replaces or re-reads the confirmation claims nothing it did not do', () => {
    const ended = fixture();
    armed(ended, {
      currentTargetVersion: () => {
        ended.gate.end('laneReset');
        return VERSION;
      },
    });
    expect(ended.gate.key('1')).toBe('discarded');
    expect(endings(ended)).toEqual(['laneReset']);

    const replaced = fixture();
    armed(replaced, {
      currentTargetVersion: () => {
        replaced.gate.begin(replaced.request());
        return VERSION;
      },
    });
    expect(replaced.gate.key('1')).toBe('discarded');
    expect(endings(replaced)).toEqual(['replaced']);
    expect(replaced.current().state).toBe('reading');

    const gone = fixture();
    armed(gone, {
      currentTargetVersion: () => {
        gone.gate.end('laneReset');
        return null;
      },
    });
    expect(gone.gate.key('1')).toBe('discarded');
    expect(endings(gone)).toEqual(['laneReset']);

    const reread = fixture();
    let pressed = false;
    armed(reread, {
      currentTargetVersion: () => {
        if (!pressed) {
          pressed = true;
          expect(reread.gate.key('7')).toBe('repeating');
        }
        return VERSION;
      },
    });
    expect(reread.gate.key('1')).toBe('discarded');
    expect(reread.effects).toEqual([]);
    expect(reread.current().state).toBe('reading');
    for (const fx of [ended, replaced, gone, reread]) {
      expect(consents(fx)).toEqual([]);
      expectEachEndedOnce(fx);
    }
  });
});

describe('[T06] consent gate: trackers that fail', () => {
  /** A tracker that sends and finishes like the scripted one, with parts that can be broken. */
  function brokenTracker(broken: { answer?: boolean; onChange?: boolean }): {
    tracker: PlaybackTracker;
    scripted: ScriptedPlaybackTracker;
  } {
    const scripted = createScriptedPlaybackTracker();
    const tracker: PlaybackTracker = {
      variant: scripted.variant,
      utteranceSent: (utterance) => scripted.utteranceSent(utterance),
      observe: (message) => scripted.observe(message),
      answer: (id) => {
        if (broken.answer === true) throw new Error('tracker failed');
        return scripted.answer(id);
      },
      onChange: (listener) => {
        const remove = scripted.onChange(listener);
        if (broken.onChange === true) throw new Error('tracker failed');
        return remove;
      },
      observedShapes: () => scripted.observedShapes(),
    };
    return { tracker, scripted };
  }

  it('[T06] a tracker whose answer throws is read as unknown: never armed, and the caller is re-prompted', () => {
    const { tracker, scripted } = brokenTracker({ answer: true });
    const fx = fixture({ tracker });
    const { utteranceId } = fx.gate.begin(fx.request());
    fx.send(utteranceId!);
    scripted.finish(utteranceId!);
    fx.scheduler.advanceBy(GUARD_MS * 10);
    expect(fx.current().state).toBe('reading');
    expect(fx.gate.key('1')).toBe('reprompted');
    expect(fx.texts()).toEqual([READBACK, UNCERTAIN, READBACK]);
    expect(consents(fx)).toEqual([]);
  });

  it('[T06] a tracker whose onChange throws leaves a gate that never arms', () => {
    const { tracker, scripted } = brokenTracker({ onChange: true });
    const fx = fixture({ tracker });
    expect(fx.errors).toHaveLength(1);
    const { utteranceId } = fx.gate.begin(fx.request());
    fx.send(utteranceId!);
    // The tracker even says the readback finished, and tells the listener it kept.
    scripted.finish(utteranceId!);
    for (let round = 0; round < 5; round += 1) {
      fx.scheduler.advanceBy(GUARD_MS);
      expect(fx.gate.key('1')).toBe('discarded');
    }
    expect(fx.current().state).toBe('reading');
    expect(consents(fx)).toEqual([]);
  });
});

describe('[T06] consent gate: the end of the call', () => {
  it('[T06] when the call is ending the pending confirmation ends, and a later begin opens nothing but is reported', () => {
    const fx = fixture();
    const first = armed(fx);
    fx.gate.stop('ending');
    expect(fx.effects).toEqual([
      { kind: 'ended', confirmation: { ...first, state: 'cancelled' }, reason: 'callEnded' },
    ]);
    expect(fx.gate.key('1')).toBe('not-pending');
    const saidBefore = fx.said.length;
    const refused = fx.gate.begin(fx.request());
    expect(refused).toMatchObject({ state: 'cancelled', utteranceId: null, interruptions: 0 });
    expect(refused.id).not.toBe(first.id);
    expect(fx.gate.pending()).toBeNull();
    expect(fx.said).toHaveLength(saidBefore);
    expect(fx.scheduler.pendingCount()).toBe(0);
    expect(fx.effects.at(-1)).toEqual({
      kind: 'ended',
      confirmation: refused,
      reason: 'callEnded',
    });
    expect(consents(fx)).toEqual([]);
    expectEachEndedOnce(fx);
  });

  it('[T06] once the call is over a begin opens nothing, schedules nothing and reports nothing', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    fx.gate.stop('over');
    expect(endings(fx)).toEqual(['callEnded']);
    expect(fx.gate.begin(fx.request()).state).toBe('cancelled');
    // A call that is over never goes back to ending.
    fx.gate.stop('ending');
    expect(fx.gate.begin(fx.request({ expiresAt: fx.scheduler.now() })).state).toBe('cancelled');
    fx.gate.interrupted();
    expect(fx.gate.key('1')).toBe('not-pending');
    expect(endings(fx)).toEqual(['callEnded']);
    expect(fx.gate.pending()).toBeNull();
    expect(fx.scheduler.pendingCount()).toBe(0);
    expect(fx.said.every((item) => item.cancelled)).toBe(true);
  });

  it('[T06] the call ending from inside a replaced effect refuses the new request', () => {
    const fx = fixture();
    fx.gate.begin(fx.request());
    once(fx, () => fx.gate.stop('ending'));
    const latest = fx.gate.begin(fx.request({ readback: () => 'READBACK B' }));
    expect(latest.state).toBe('cancelled');
    expect(endings(fx)).toEqual(['replaced', 'callEnded']);
    expect(fx.texts()).toEqual([]);
    expectEachEndedOnce(fx);
  });

  it('[T06] stop refuses a stage it does not know', () => {
    const fx = fixture();
    expect(() => fx.gate.stop('open' as 'over')).toThrow(TypeError);
    fx.gate.begin(fx.request());
    expect(fx.gate.pending()?.state).toBe('reading');
  });
});

const WITHDRAWAL = { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') } as const;

interface PendingState {
  readonly name: string;
  /** A fresh fixture with one confirmation pending in this state. */
  readonly into: () => Fixture;
}

/** Every state a pending confirmation can be in when a key arrives, each from a fresh start. */
const PENDING_STATES: readonly PendingState[] = [
  {
    name: 'its readback queued, not yet sent',
    into: () => {
      const fx = fixture();
      fx.gate.begin(fx.request());
      return fx;
    },
  },
  {
    name: 'its readback playing',
    into: () => {
      const fx = fixture();
      sentReadback(fx);
      fx.scheduler.advanceBy(500);
      return fx;
    },
  },
  {
    name: 'its readback in flight while the tracker answers unknown',
    into: () => {
      const fx = fixture({ tracker: 'fail-closed' });
      sentReadback(fx);
      fx.scheduler.advanceBy(2_000);
      return fx;
    },
  },
  {
    name: 'its readback finished, inside the guard window',
    into: () => {
      const fx = fixture();
      fx.gate.begin(fx.request());
      fx.playOut();
      fx.scheduler.advanceBy(GUARD_MS - 1);
      return fx;
    },
  },
  ...INTERRUPTION_SIGNALS.map((signal): PendingState => ({
    name: `the wait after an interruption reported with ${signal}`,
    into: () => {
      const fx = fixture();
      sentReadback(fx);
      fx.scheduler.advanceBy(500);
      fx.gate.interrupted(signal);
      fx.scheduler.advanceBy(100);
      return fx;
    },
  })),
  {
    name: 'the wait after the tracker reported the readback cut off',
    into: () => {
      const fx = fixture();
      const { readback } = sentReadback(fx);
      fx.scheduler.advanceBy(500);
      (fx.tracker as ScriptedPlaybackTracker).interrupt(readback);
      fx.scheduler.advanceBy(100);
      return fx;
    },
  },
  {
    name: 'the third interruption, before the stopped line is said',
    into: () => {
      const fx = fixture();
      fx.gate.begin(fx.request());
      interruptAndWait(fx);
      interruptAndWait(fx);
      fx.gate.interrupted();
      return fx;
    },
  },
  {
    name: 'the replays stopped',
    into: () => {
      const fx = fixture();
      fx.gate.begin(fx.request());
      for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(fx);
      expect(fx.texts()).toEqual([STOPPED]);
      return fx;
    },
  },
  {
    name: 'armed',
    into: () => {
      const fx = fixture();
      armed(fx);
      return fx;
    },
  },
  {
    name: 'a withdraw offer with its readback playing',
    into: () => {
      const fx = fixture();
      const { utteranceId } = fx.gate.begin(fx.request({ subject: WITHDRAWAL }));
      fx.send(utteranceId!);
      return fx;
    },
  },
  {
    name: 'a withdraw offer in the wait after an interruption',
    into: () => {
      const fx = fixture();
      fx.gate.begin(fx.request({ subject: WITHDRAWAL }));
      fx.gate.interrupted('utteranceEnded');
      return fx;
    },
  },
  {
    name: 'a withdraw offer, armed',
    into: () => {
      const fx = fixture();
      armed(fx, { subject: WITHDRAWAL });
      return fx;
    },
  },
];

describe('[T06] consent gate: 2 cancels at any time', () => {
  it.each(PENDING_STATES)(
    '[T06] $name: 2 ends it as cancelled, nothing is sent, said or read again, and a later 1 sends nothing',
    ({ into }) => {
      const fx = into();
      const before = fx.current();
      const saidBefore = fx.said.length;
      expect(fx.gate.key('2')).toBe('cancelled');
      expect(fx.effects).toEqual([
        { kind: 'ended', confirmation: { ...before, state: 'cancelled' }, reason: 'cancelled' },
      ]);
      // No uncertain line, no readback and no stopped line; nothing of it is left to be sent.
      expect(fx.said).toHaveLength(saidBefore);
      expect(fx.said.filter((item) => !item.sent && !item.cancelled)).toEqual([]);
      expect(fx.gate.pending()).toBeNull();
      // No guard, wait or expiry timer is left, so nothing is read again later.
      expect(fx.scheduler.pendingCount()).toBe(0);
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(fx.said).toHaveLength(saidBefore);
      expect(fx.gate.key('1')).toBe('not-pending');
      expect(consents(fx)).toEqual([]);
      expectEachEndedOnce(fx);
    },
  );

  it('[T06] a withdraw offer cancelled by 2 before it armed withdraws nothing: the request stays open', () => {
    const fx = fixture();
    const offer = fx.gate.begin(fx.request({ subject: WITHDRAWAL }));
    expect(fx.gate.key('2')).toBe('cancelled');
    expect(fx.effects).toEqual([
      { kind: 'ended', confirmation: { ...offer, state: 'cancelled' }, reason: 'cancelled' },
    ]);
    expect(consents(fx)).toEqual([]);
  });

  it('[T06] every other key keeps its answer before arming: discarded, or reprompted while the tracker answers unknown', () => {
    const playing = fixture();
    sentReadback(playing);
    const unknown = fixture({ tracker: 'fail-closed' });
    sentReadback(unknown);
    for (const key of DTMF_KEYS.filter((pressed) => pressed !== '2')) {
      expect(playing.gate.key(key)).toBe(key === '*' ? 'released' : 'discarded');
      expect(unknown.gate.key(key)).toBe(key === '*' ? 'released' : 'reprompted');
    }
    for (const fx of [playing, unknown]) {
      expect(fx.effects).toEqual([]);
      expect(fx.current().state).toBe('reading');
    }
  });
});

/** A scripted tracker that answers `unknown` for every utterance put in `unknown`. */
function unknownOnRequestTracker(): {
  readonly tracker: ScriptedPlaybackTracker;
  readonly unknown: Set<UtteranceId>;
} {
  const scripted = createScriptedPlaybackTracker();
  const unknown = new Set<UtteranceId>();
  const tracker: ScriptedPlaybackTracker = {
    variant: 'scripted',
    utteranceSent: (utterance) => scripted.utteranceSent(utterance),
    observe: (message) => scripted.observe(message),
    answer: (id) => (unknown.has(id) ? 'unknown' : scripted.answer(id)),
    onChange: (listener) => scripted.onChange(listener),
    observedShapes: () => scripted.observedShapes(),
    sent: () => scripted.sent(),
    lastSent: () => scripted.lastSent(),
    finish: (id) => scripted.finish(id),
    interrupt: (id) => scripted.interrupt(id),
  };
  return { tracker, unknown };
}

/** A current turn of a call of its own. */
const freshTurn = (): Turn => createTurnSerialiser().begin();

/**
 * A 1 for a confirmation that is armed and held. Nothing is sent: the caller is told so and hears the
 * question again, as a new reading that changes nothing else of the confirmation. No further 1 counts
 * before that reading was heard to its end and the guard window has passed.
 */
function expectHeldAndAskedAgain(fx: Fixture): void {
  const before = fx.current();
  const texts = fx.texts();
  const effects = [...fx.effects];
  expect(fx.gate.key('1')).toBe('held');
  const asked = fx.current();
  expect(asked).toEqual({ ...before, state: 'reading', utteranceId: asked.utteranceId });
  expect(asked.utteranceId).not.toBe(before.utteranceId);
  expect(fx.gate.key('1'), 'before the new reading is said').toBe('discarded');
  expect(fx.current()).toEqual(asked);
  expect(fx.texts()).toEqual([...texts, NOT_COUNTED, READBACK]);
  fx.playOut();
  expect(fx.gate.key('1'), 'before the guard window has passed').toBe('discarded');
  fx.scheduler.advanceBy(GUARD_MS);
  expect(fx.current()).toEqual({ ...asked, state: 'armed' });
  expect(fx.effects, 'nothing is over').toEqual(effects);
}

/** The same, and then one 1 consents, once. */
function expectHeldThenConsented(fx: Fixture): void {
  expectHeldAndAskedAgain(fx);
  const count = consents(fx).length;
  expect(fx.gate.key('1')).toBe('consented');
  expect(fx.gate.key('1')).toBe('not-pending');
  expect(consents(fx)).toHaveLength(count + 1);
}

describe('[T06] consent gate: held while the call works out what the caller said', () => {
  it('[T06] armed and held, a 1 is held: nothing is sent, the caller is told so and hears the question again; a 1 after that reading was heard consents once', () => {
    const fx = fixture();
    armed(fx);
    fx.gate.heard(freshTurn());
    expectHeldThenConsented(fx);
  });

  it('[T06] understood with the holding turn while it is current ends the hold: the next 1 consents', () => {
    for (const heardWhile of ['armed', 'reading'] as const) {
      const fx = fixture();
      const turn = freshTurn();
      if (heardWhile === 'armed') {
        armed(fx);
        fx.gate.heard(turn);
      } else {
        fx.gate.begin(fx.request());
        fx.gate.heard(turn);
        fx.playOut();
        fx.scheduler.advanceBy(GUARD_MS);
      }
      fx.gate.understood(turn);
      expect(fx.gate.key('1')).toBe('consented');
      expect(consents(fx)).toHaveLength(1);
    }
  });

  it('[T06] a later heard makes its turn the holding one: understood with the earlier turn ends nothing', () => {
    const fx = fixture();
    // Two turns that are both current, so only which one holds decides.
    const first = freshTurn();
    const second = freshTurn();
    armed(fx);
    fx.gate.heard(first);
    fx.gate.heard(second);
    fx.gate.understood(first);
    expectHeldAndAskedAgain(fx);
    fx.gate.heard(first);
    fx.gate.heard(second);
    fx.gate.understood(second);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] understood with an older turn, a look-alike, a turn that fails or a value that is not a turn ends nothing and never throws', () => {
    const turns = createTurnSerialiser();
    const older = turns.begin();
    const holding = turns.begin();
    const lookalike: Turn = {
      id: holding.id,
      signal: holding.signal,
      isCurrent: () => true,
      act: () => true,
    };
    const failing = {
      isCurrent: (): boolean => {
        throw new Error('the turn failed');
      },
    };
    const fx = fixture();
    armed(fx);
    fx.gate.heard(holding);
    for (const value of [older, lookalike, failing, '1', undefined, null, {}, 42, () => true]) {
      expect(() => fx.gate.understood(value as Turn)).not.toThrow();
    }
    expectHeldThenConsented(fx);
  });

  it('[T06] understood with the holding turn once it is no longer current ends nothing', () => {
    for (const reason of ['interruption', 'newInput', 'pause', 'reset', 'callEnded'] as const) {
      const fx = fixture();
      const turns = createTurnSerialiser();
      const turn = turns.begin();
      armed(fx);
      fx.gate.heard(turn);
      turns.invalidate(reason);
      expect(() => fx.gate.understood(turn)).not.toThrow();
      expectHeldThenConsented(fx);
    }
  });

  it('[T06] a value that is not a turn still holds when heard, and understood with it never ends that hold', () => {
    const failing = {
      isCurrent: (): boolean => {
        throw new Error('the turn failed');
      },
    };
    for (const value of ['1', undefined, null, {}, failing]) {
      const fx = fixture();
      armed(fx);
      fx.gate.heard(value as Turn);
      expect(() => fx.gate.understood(value as Turn)).not.toThrow();
      expectHeldThenConsented(fx);
    }
  });

  it('[T06] understood with nothing pending, or while nothing is held, does nothing', () => {
    const fx = fixture();
    const turn = freshTurn();
    expect(() => fx.gate.understood(turn)).not.toThrow();
    armed(fx);
    fx.gate.understood(turn);
    expect(fx.effects).toEqual([]);
    expect(fx.current().state).toBe('armed');
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] heard with nothing pending holds nothing: a confirmation opened afterwards is not held', () => {
    const fx = fixture();
    fx.gate.heard(freshTurn());
    expect(fx.said).toEqual([]);
    expect(fx.effects).toEqual([]);
    expect(fx.scheduler.pendingCount()).toBe(0);
    armed(fx);
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] heard ends, arms, reads, replays and consents nothing', () => {
    const fx = fixture();
    const turns = createTurnSerialiser();
    const { sentAt } = sentReadback(fx);
    fx.gate.heard(turns.begin());
    expect(fx.current()).toMatchObject({ state: 'reading', interruptions: 0 });
    // The replay after an interruption comes when it would anyway.
    fx.scheduler.advanceTo(sentAt + 1_000);
    fx.gate.interrupted('utteranceEnded');
    fx.gate.heard(turns.begin());
    fx.scheduler.advanceTo(sentAt + 1_000 + QUIET_MS - 1);
    expect(fx.texts()).toEqual([READBACK]);
    fx.scheduler.advanceBy(1);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    // The replay arms when it would anyway, and an armed confirmation stays armed.
    fx.playOut();
    fx.gate.heard(turns.begin());
    fx.scheduler.advanceBy(GUARD_MS - 1);
    expect(fx.current().state).toBe('reading');
    fx.scheduler.advanceBy(1);
    expect(fx.current().state).toBe('armed');
    fx.gate.heard(turns.begin());
    expect(fx.current()).toMatchObject({ state: 'armed', interruptions: 1 });
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    expect(fx.effects).toEqual([]);
  });

  it('[T06] before arming, a 1 while held gets the answer it gets anyway: discarded, or reprompted while the tracker answers unknown', () => {
    const playing = fixture();
    sentReadback(playing);
    playing.gate.heard(freshTurn());
    expect(playing.gate.key('1')).toBe('discarded');
    expect(playing.texts()).toEqual([READBACK]);

    const unknown = fixture({ tracker: 'fail-closed' });
    sentReadback(unknown);
    unknown.gate.heard(freshTurn());
    expect(unknown.gate.key('1')).toBe('reprompted');
    expect(unknown.texts()).toEqual([READBACK, UNCERTAIN, READBACK]);
    for (const fx of [playing, unknown]) expect(consents(fx)).toEqual([]);
  });

  it('[T06] a 1 while still reading and held is discarded and ends the hold: the first 1 after arming consents', () => {
    for (const when of ['while the readback plays', 'inside the guard window'] as const) {
      const fx = fixture();
      fx.gate.begin(fx.request());
      fx.gate.heard(freshTurn());
      if (when === 'inside the guard window') {
        fx.playOut();
        fx.scheduler.advanceBy(GUARD_MS - 1);
        expect(fx.gate.key('1')).toBe('discarded');
        fx.scheduler.advanceBy(1);
      } else {
        expect(fx.gate.key('1')).toBe('discarded');
        fx.playOut();
        fx.scheduler.advanceBy(GUARD_MS);
      }
      expect(fx.current().state).toBe('armed');
      expect(fx.gate.key('1')).toBe('consented');
      expect(consents(fx)).toHaveLength(1);
    }
  });

  it('[T06] held, then 7: repeating, and the hold ends; once the repeat finished and the guard window passed, 1 consents', () => {
    const fx = fixture();
    armed(fx);
    fx.gate.heard(freshTurn());
    expect(fx.gate.key('7')).toBe('repeating');
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('armed');
    expect(fx.gate.key('1')).toBe('consented');

    // After the replays stopped as well.
    const stopped = fixture();
    stopped.gate.begin(stopped.request());
    for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) interruptAndWait(stopped);
    stopped.gate.heard(freshTurn());
    expect(stopped.gate.key('7')).toBe('repeating');
    stopped.playOut();
    stopped.scheduler.advanceBy(GUARD_MS);
    expect(stopped.gate.key('1')).toBe('consented');
  });

  it('[T06] held, then 2: cancelled, armed or not', () => {
    for (const armedFirst of [true, false]) {
      const fx = fixture();
      if (armedFirst) armed(fx);
      else fx.gate.begin(fx.request());
      fx.gate.heard(freshTurn());
      expect(fx.gate.key('2')).toBe('cancelled');
      expect(endings(fx)).toEqual(['cancelled']);
      expect(fx.gate.key('1')).toBe('not-pending');
      expect(consents(fx)).toEqual([]);
    }
  });

  it('[T06] held, then a re-prompt: the hold ends, so the first 1 after the new readback armed consents', () => {
    const { tracker, unknown } = unknownOnRequestTracker();
    const fx = fixture({ tracker });
    const { readback } = sentReadback(fx);
    fx.gate.heard(freshTurn());
    unknown.add(readback);
    expect(fx.gate.key('7')).toBe('reprompted');
    expect(fx.texts()).toEqual([READBACK, UNCERTAIN, READBACK]);
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('armed');
    expect(fx.gate.key('1')).toBe('consented');
  });

  it('[T06] held, then begin: the held confirmation ends as replaced, and the new one is not held', () => {
    const fx = fixture();
    armed(fx);
    fx.gate.heard(freshTurn());
    fx.gate.begin(fx.request());
    expect(endings(fx)).toEqual(['replaced']);
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.gate.key('1')).toBe('consented');
    expect(endings(fx)).toEqual(['replaced', 'consented']);
  });

  it('[T06] an utterance over the readback holds it through the replay: once the replay armed, a 1 before understood is held, and only a 1 after the question was heard again consents', () => {
    const fx = fixture();
    const { sentAt } = sentReadback(fx);
    // The platform reports the utterance when it starts and when it is complete; the session
    // tells the gate of the complete one.
    fx.scheduler.advanceTo(sentAt + 1_000);
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceTo(sentAt + 2_000);
    fx.gate.interrupted('utteranceEnded');
    fx.gate.heard(freshTurn());
    fx.scheduler.advanceBy(QUIET_MS);
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    fx.playOut();
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current()).toMatchObject({ state: 'armed', interruptions: 1 });
    expectHeldThenConsented(fx);
    expect(consents(fx)).toHaveLength(1);
  });

  it('[T06] no interruption signal and no replay ends the hold', () => {
    const fx = fixture();
    armed(fx);
    fx.gate.heard(freshTurn());
    for (const signal of [undefined, ...INTERRUPTION_SIGNALS]) fx.gate.interrupted(signal);
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.gate.key('1')).toBe('held');
    expect(consents(fx)).toEqual([]);

    // Reading: each kind of interruption loses the readback, which is read again; the hold stays.
    for (const cut of ['speaking', 'utteranceEnded', 'cutOff'] as const) {
      const replayed = fixture();
      const { readback } = sentReadback(replayed);
      replayed.gate.heard(freshTurn());
      if (cut === 'cutOff') (replayed.tracker as ScriptedPlaybackTracker).interrupt(readback);
      else replayed.gate.interrupted(cut);
      replayed.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(replayed.texts()).toEqual([READBACK, READBACK]);
      replayed.playOut();
      replayed.scheduler.advanceBy(GUARD_MS);
      expect(replayed.current()).toMatchObject({ state: 'armed', interruptions: 1 });
      expectHeldThenConsented(replayed);
    }

    // Two replays in a row.
    const twice = fixture();
    sentReadback(twice);
    twice.gate.heard(freshTurn());
    for (const signal of INTERRUPTION_SIGNALS) {
      twice.gate.interrupted(signal);
      twice.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    }
    twice.playOut();
    twice.scheduler.advanceBy(GUARD_MS);
    expect(twice.current()).toMatchObject({ state: 'armed', interruptions: 2 });
    expectHeldThenConsented(twice);
  });

  it('[T06] seeded random walks of heard, understood, turns, keys, signals, playback reports and time: a 1 while held never consents, armed it is answered held, and the question is read again, while its finish stands and reprompted when it does not, and held is never the answer otherwise', () => {
    const waits = [0, 1, GUARD_MS - 1, GUARD_MS, QUIET_MS, REPLAY_HOLD_LIMIT_MS];
    const keys = ['1', '1', '1', '2', '7', '3', '#', '*'] as const;
    let helds = 0;
    /** Each 1 on a held, armed confirmation whose finish the tracker had taken back. */
    let takenBack = 0;
    let consented = 0;
    let lifted = 0;
    /** Each 1 for words said between a held 1 and the reading that it brought. */
    let heldThrough = 0;
    /** Each other key but 2 and star between a held 1 and that reading. */
    let otherKeys = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const fx = fixture();
      const scripted = fx.tracker as ScriptedPlaybackTracker;
      const turns = createTurnSerialiser();
      const past: Turn[] = [];
      /** The model: the confirmation that is held, and the value that holds it. */
      let hold: { readonly id: string; readonly by: unknown } | null = null;
      /** The latest reading that a held 1 brought. */
      let readForOne: UtteranceId | null = null;
      const heldNow = (): boolean => hold !== null && hold.id === fx.gate.pending()?.id;
      fx.gate.begin(fx.request());
      for (let step = 0; step < 300; step += 1) {
        const roll = random();
        if (roll < 0.25) {
          const key = pick(keys);
          const before = fx.gate.pending();
          const wasHeld = heldNow();
          // What the tracker itself says of that reading before the key: whether its finish stands.
          const reading = before?.utteranceId ?? null;
          const stood = reading !== null && scripted.answer(reading) === 'finished';
          const count = consents(fx).length;
          const result = fx.gate.key(key);
          if (key === '1' && wasHeld) {
            expect(result).not.toBe('consented');
            expect(consents(fx)).toHaveLength(count);
            if (before?.state === 'armed' && result !== 'not-pending') {
              expect(result).toBe(stood ? 'held' : 'reprompted');
              if (stood) helds += 1;
              else takenBack += 1;
            }
          }
          if (result === 'held') {
            expect(key === '1' && wasHeld && before?.state === 'armed' && stood).toBe(true);
            const asked = fx.current();
            expect(asked).toEqual({ ...before, state: 'reading', utteranceId: asked.utteranceId });
            expect(asked.utteranceId, 'a new reading').not.toBe(reading);
            readForOne = asked.utteranceId;
          }
          // Another key but 2 and star before that reading was said changes nothing: a hold set since
          // stays too.
          const again =
            key !== '2' &&
            key !== '*' &&
            reading !== null &&
            reading === readForOne &&
            fx.said.find((item) => item.id === reading)?.sent !== true;
          if (again && result !== 'not-pending') {
            expect(result).toBe('discarded');
            expect(fx.gate.pending()).toEqual(before);
            if (key !== '1') otherKeys += 1;
            else if (wasHeld) heldThrough += 1;
          }
          if (result === 'consented') consented += 1;
          if ((key === '1' && !again) || result === 'repeating' || result === 'reprompted') {
            hold = null;
          }
        } else if (roll < 0.35) {
          // A final utterance: a new turn, heard by the gate.
          const turn = turns.begin();
          past.push(turn);
          const now = fx.gate.pending();
          fx.gate.heard(turn);
          hold = now === null ? null : { id: now.id, by: turn };
        } else if (roll < 0.47) {
          // The flow says it worked out a turn: the live one, an older one, or something else.
          const live = turns.current();
          const value: unknown =
            random() < 0.6 && live !== null ? live : pick<unknown>([...past, '1', undefined, {}]);
          const lifts = heldNow() && hold?.by === value && (value as Turn).isCurrent() === true;
          fx.gate.understood(value as Turn);
          if (lifts) {
            hold = null;
            lifted += 1;
          }
        } else if (roll < 0.52) {
          turns.invalidate(pick(['interruption', 'newInput'] as const));
        } else if (roll < 0.6) {
          fx.gate.interrupted(pick([undefined, 'speaking', 'utteranceEnded'] as const));
        } else if (roll < 0.75) {
          fx.scheduler.advanceBy(pick(waits));
        } else if (roll < 0.9) {
          // The readback in flight is sent, and finishes.
          const inFlight = fx.gate.pending()?.utteranceId ?? null;
          if (inFlight !== null) {
            if (fx.said.find((item) => item.id === inFlight)?.sent !== true) fx.send(inFlight);
            scripted.finish(inFlight);
          }
        } else if (roll < 0.95) {
          const last = scripted.lastSent();
          if (last !== null) scripted.interrupt(last.id);
        } else {
          fx.gate.begin(fx.request());
        }
      }
      expectEachEndedOnce(fx);
    }
    // The walks were held at a 1 while armed, with the finish standing and taken back, pressed 1
    // again with words said in between, and other keys as well, lifted holds and consented.
    expect(helds).toBeGreaterThan(0);
    expect(takenBack).toBeGreaterThan(0);
    expect(heldThrough).toBeGreaterThan(0);
    expect(otherKeys).toBeGreaterThan(0);
    expect(lifted).toBeGreaterThan(0);
    expect(consented).toBeGreaterThan(0);
  });
});

/*
 * A reading that renders to no words is no reading. A readback can render to no words, and the
 * speech queue never sends such a render. From the moment the reading that the confirmation waits
 * on renders to no words, the confirmation has no readback in flight: it cannot arm until a later
 * reading with words has finished and the guard window has passed; 7 reads it again; caller speech
 * is not an interrupted readback, and the reading is tried again once the wait for the replay
 * ends; and the words the request gives for that case are said in its place, as a line of the
 * confirmation that never arms it. Only a rendering of the reading the confirmation waits on at
 * that moment counts.
 *
 * The fixture below stands in for the speech queue. It renders each waiting utterance only when it
 * sends it, oldest first, and sends anything queued while one renders after it. It drops an
 * utterance that renders to no words or whose render fails, and the tracker never hears of it. It
 * records each text as it was sent, and what was said is judged from those records alone, never by
 * rendering again.
 */

/** The words a request gives to say in place of a reading that renders to no words. */
const WITHHELD = 'I cannot read your request back now. Nothing was sent.';

/** One utterance the gate queued, as the stand-in queue holds it. */
interface QueuedLine {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  /**
   * `waiting` until the queue takes it; `rendering` while it renders; `sent` once its words went
   * out; `dropped` when it rendered to no words or its render failed; `cancelled` when it was taken
   * back unsent.
   */
  state: 'waiting' | 'rendering' | 'sent' | 'dropped' | 'cancelled';
}

/** Words as they were sent, and the utterance they were sent under. */
interface SentLine {
  readonly id: UtteranceId;
  readonly text: string;
}

interface SpeechFixture {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly tracker: PlaybackTracker;
  /** Every utterance the gate queued, in the order it queued them. */
  readonly queued: QueuedLine[];
  /** Every text the queue sent, in the order it sent them. */
  readonly sent: SentLine[];
  readonly effects: Effect[];
  readonly errors: unknown[];
  /** Every confirmation `begin` returned, in order. */
  readonly opened: Confirmation[];
  /** What the readback renders to when the queue takes it: empty while it has no words. */
  readback: string;
  /** What the words for a reading with no words render to when the queue takes them. */
  withheld: string;
  version: Version | null;
  readonly request: (overrides?: Partial<ConfirmationRequest>) => ConfirmationRequest;
  /**
   * Takes the oldest waiting utterance, renders it and sends its words, or drops it when it
   * renders to no words. False when nothing waits.
   */
  readonly sendNext: () => boolean;
  /** Sends every waiting utterance, oldest first, and any queued while one of them renders. */
  readonly flush: () => void;
  /** The texts sent, in order. */
  readonly texts: () => string[];
  /** The tracker says a sent utterance finished playing. */
  readonly finish: (id: UtteranceId) => void;
  /** The tracker says a sent utterance was cut off. */
  readonly cutOff: (id: UtteranceId) => void;
  /** The pending confirmation; fails the test when none is pending. */
  readonly current: () => Confirmation;
}

interface SpeechFixtureOptions {
  readonly tracker?: 'scripted' | 'event' | 'fail-closed' | PlaybackTracker;
  /** The quiet window after the caller's utterance ends; `QUIET_MS` unless given. */
  readonly quietMs?: number;
}

/** The most utterances one flush sends before the test calls the queue stuck. */
const MAX_FLUSHED = 100;

function speechFixture(options: SpeechFixtureOptions = {}): SpeechFixture {
  const scheduler = createFakeScheduler(1_000_000);
  const tracker: PlaybackTracker =
    typeof options.tracker === 'object'
      ? options.tracker
      : options.tracker === 'fail-closed'
        ? createFailClosedPlaybackTracker()
        : options.tracker === 'event'
          ? createEventPlaybackTracker({
              clock: scheduler,
              logger: createLogger({ destination: createLineCapture().destination }),
            })
          : createScriptedPlaybackTracker();
  const queued: QueuedLine[] = [];
  const sent: SentLine[] = [];
  const effects: Effect[] = [];
  const errors: unknown[] = [];
  const opened: Confirmation[] = [];
  let count = 0;

  const raw = createGate(
    {
      call: CallHandleSchema.parse('call-handle'),
      clock: scheduler,
      scheduler,
      guardMs: GUARD_MS,
      quietMs: options.quietMs ?? QUIET_MS,
      tracker,
      speech: {
        say(utterance: Utterance): UtteranceId {
          count += 1;
          const id = `u${String(count)}` as UtteranceId;
          queued.push({ id, utterance, state: 'waiting' });
          return id;
        },
        cancel(id: UtteranceId): boolean {
          // Only an utterance still waiting can be taken back: not one being rendered or sent.
          const line = queued.find((item) => item.id === id);
          if (line?.state !== 'waiting') return false;
          line.state = 'cancelled';
          return true;
        },
      },
      prompts: PROMPTS,
      effects: {
        consented: (confirmation) => {
          effects.push({ kind: 'consented', confirmation });
        },
        ended: (confirmation, reason) => {
          effects.push({ kind: 'ended', confirmation, reason });
        },
      },
    },
    { reportError: (error) => errors.push(error) },
  );
  const gate: CallConsentGate = Object.freeze({
    ...raw,
    begin(request: ConfirmationRequest): Confirmation {
      const confirmation = raw.begin(request);
      opened.push(confirmation);
      return confirmation;
    },
  });

  const sendNext = (): boolean => {
    const line = queued.find((item) => item.state === 'waiting');
    if (line === undefined) return false;
    line.state = 'rendering';
    let text: unknown;
    try {
      text = line.utterance.render();
    } catch {
      text = null;
    }
    if (typeof text !== 'string' || text.length === 0) {
      line.state = 'dropped';
      return true;
    }
    line.state = 'sent';
    sent.push({ id: line.id, text });
    tracker.utteranceSent({
      id: line.id,
      priority: line.utterance.priority,
      text,
      sentAt: scheduler.now(),
    });
    return true;
  };

  const fx: SpeechFixture = {
    gate,
    scheduler,
    tracker,
    queued,
    sent,
    effects,
    errors,
    opened,
    readback: READBACK,
    withheld: WITHHELD,
    version: VERSION,
    request: (overrides = {}) => ({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VERSION,
      currentTargetVersion: () => fx.version,
      readback: () => fx.readback,
      expiresAt: scheduler.now() + DRAFT_LIFE_MS,
      ...overrides,
    }),
    sendNext,
    flush() {
      for (let taken = 0; sendNext(); taken += 1) {
        if (taken >= MAX_FLUSHED) throw new Error('the queue never emptied');
      }
    },
    texts: () => sent.map((line) => line.text),
    finish(id) {
      (tracker as ScriptedPlaybackTracker).finish(id);
    },
    cutOff(id) {
      (tracker as ScriptedPlaybackTracker).interrupt(id);
    },
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing pending');
      return pending;
    },
  };
  return fx;
}

/**
 * A request that gives the words to say in place of a reading that renders to no words: what
 * `withheld` holds when they are rendered.
 */
function withholding(
  fx: SpeechFixture,
  overrides: Partial<ConfirmationRequest> = {},
): ConfirmationRequest {
  return fx.request({ ...overrides, readbackWithheld: () => fx.withheld });
}

/**
 * Opens a confirmation whose first reading renders to no words when the queue takes it, and lets
 * the queue send what it can. The confirmation is then reading, with no readback in flight.
 */
function withheldFixture(options: SpeechFixtureOptions = {}): SpeechFixture {
  const fx = speechFixture(options);
  fx.readback = '';
  fx.gate.begin(withholding(fx));
  fx.flush();
  expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
  return fx;
}

/**
 * The caller speaks over three readbacks before any goes out: the replays stop, and the stopped
 * line is the only thing sent.
 */
function stopReplays(fx: SpeechFixture): void {
  for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) {
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS);
  }
  fx.flush();
  expect(fx.texts()).toEqual([STOPPED]);
  expect(fx.current()).toMatchObject({
    utteranceId: null,
    interruptions: MAX_INTERRUPTED_READBACKS,
  });
}

/**
 * Three interrupted readbacks stop the replays and the stopped line goes out; then 7 has the
 * reading read again, and that reading renders to no words.
 */
function stoppedThenWithheld(): SpeechFixture {
  const fx = speechFixture();
  fx.gate.begin(withholding(fx));
  stopReplays(fx);
  fx.readback = '';
  expect(fx.gate.key('7')).toBe('repeating');
  fx.flush();
  expect(fx.current()).toMatchObject({
    state: 'reading',
    utteranceId: null,
    interruptions: MAX_INTERRUPTED_READBACKS,
  });
  return fx;
}

/** Renders a queued utterance once more, as a queue might, and sends nothing. */
function renderAgain(fx: SpeechFixture, id: UtteranceId): void {
  const line = fx.queued.find((item) => item.id === id);
  if (line === undefined) throw new Error('unknown utterance');
  try {
    line.utterance.render();
  } catch {
    // The queue drops a render that fails; only what the gate does after it matters here.
  }
}

/** The readback the pending confirmation waits on; fails the test when none is in flight. */
function inFlight(fx: SpeechFixture): UtteranceId {
  const id = fx.current().utteranceId;
  if (id === null) throw new Error('no reading in flight');
  return id;
}

/**
 * Sends the next waiting utterance. When it is the reading the confirmation waits on, that reading
 * stays in flight if it rendered with words; from the moment it renders to no words, none is.
 */
function sendChecked(fx: SpeechFixture): void {
  const awaited = fx.gate.pending()?.utteranceId ?? null;
  const next = fx.queued.find((line) => line.state === 'waiting');
  const hasWords = fx.readback !== '';
  fx.sendNext();
  if (awaited !== null && next?.id === awaited && fx.gate.pending() !== null) {
    expect(fx.current().utteranceId).toBe(hasWords ? awaited : null);
  }
}

const consentsIn = (fx: SpeechFixture): Effect[] =>
  fx.effects.filter((effect) => effect.kind === 'consented');

const endingsIn = (fx: SpeechFixture): string[] =>
  fx.effects.map((effect) => (effect.kind === 'ended' ? effect.reason : 'consented'));

/** The texts sent from position `mark` of the records on. */
const textsSince = (fx: SpeechFixture, mark: number): string[] =>
  fx.sent.slice(mark).map((line) => line.text);

const TRACKERS = ['scripted', 'event', 'fail-closed'] as const;

/** Each caller signal, and none. */
const SIGNALS = [undefined, ...INTERRUPTION_SIGNALS] as const;

/** Every key but 2, 7 and the star key. */
const OTHER_KEYS: readonly DtmfKey[] = DTMF_KEYS.filter(
  (key) => key !== '2' && key !== '7' && key !== '*',
);

/**
 * The reading in flight went out with words: the tracker says it finished, a 1 inside the guard
 * window is discarded, the gate arms on that reading once the window has passed, and a fresh 1
 * consents once.
 */
function finishThenConsent(fx: SpeechFixture): void {
  const reading = inFlight(fx);
  expect(fx.sent.find((line) => line.id === reading)?.text).toBe(READBACK);
  fx.finish(reading);
  fx.scheduler.advanceBy(GUARD_MS - 1);
  expect(fx.gate.key('1')).toBe('discarded');
  fx.scheduler.advanceBy(1);
  expect(fx.current()).toMatchObject({ state: 'armed', utteranceId: reading });
  expect(fx.gate.key('1')).toBe('consented');
  expect(consentsIn(fx)).toHaveLength(1);
  expect(fx.gate.pending()).toBeNull();
}

/**
 * Ends what is still pending and lets every timer run, then checks that each confirmation `begin`
 * returned was reported exactly once, that nothing the gate said is left waiting to be sent, and
 * that no timer of the gate failed.
 */
function expectEachEndedOnceIn(fx: SpeechFixture): void {
  fx.gate.end('callEnded');
  fx.scheduler.advanceBy(DRAFT_LIFE_MS * 2);
  expect(fx.gate.pending()).toBeNull();
  expect(fx.scheduler.pendingCount()).toBe(0);
  const ids = new Set(fx.opened.map((confirmation) => confirmation.id));
  for (const id of ids) {
    expect(fx.effects.filter((effect) => effect.confirmation.id === id)).toHaveLength(1);
  }
  for (const effect of fx.effects) expect(ids.has(effect.confirmation.id)).toBe(true);
  expect(fx.queued.filter((line) => line.state === 'waiting')).toEqual([]);
  expect(fx.errors).toEqual([]);
}

describe('[T06] consent gate: a reading that renders to no words is no reading', () => {
  it('[T06] consent gate: once the reading it waits on renders to no words, it has no readback in flight; finishes of everything sent and any wait arm nothing, and only a later reading with words, finished, plus the guard window arms it for one fresh 1', () => {
    const fx = speechFixture();
    const opened = fx.gate.begin(withholding(fx));
    expect(opened).toMatchObject({ state: 'reading', interruptions: 0 });
    expect(opened.utteranceId).not.toBeNull();
    // The bill cannot be checked by the time the queue takes the reading: it has no words.
    fx.readback = '';
    fx.flush();
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    for (const line of fx.sent) fx.finish(line.id);
    for (const wait of [GUARD_MS, QUIET_MS, REPLAY_HOLD_LIMIT_MS, 20_000]) {
      fx.scheduler.advanceBy(wait);
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    }
    expect(fx.gate.key('1')).toBe('discarded');
    expect(consentsIn(fx)).toEqual([]);

    // The bill can be checked again: 7 has the reading read again, and now it has words.
    fx.readback = READBACK;
    expect(fx.gate.key('7')).toBe('repeating');
    const reading = fx.current().utteranceId;
    expect(reading).not.toBeNull();
    fx.flush();
    expect(fx.sent.at(-1)).toEqual({ id: reading, text: READBACK });
    expect(fx.gate.key('1')).toBe('discarded');
    finishThenConsent(fx);
    expect(fx.errors).toEqual([]);
  });

  it('[T06] consent gate: a reading with words keeps its readback in flight, and arms the gate once it finished and the guard window passed, as before', () => {
    const fx = speechFixture();
    const opened = fx.gate.begin(withholding(fx));
    fx.flush();
    expect(fx.texts()).toEqual([READBACK]);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: opened.utteranceId,
      interruptions: 0,
    });
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: opened.utteranceId });
    expect(fx.gate.key('1')).toBe('discarded');
    finishThenConsent(fx);
    expect(fx.texts()).toEqual([READBACK]);
  });

  it('[T06] consent gate: seeded random walks after a reading that rendered to no words: keys, speech, sends, finishes of anything sent, words that come and go and time never arm or consent but by a reading with words that finished a guard window ago', () => {
    const signals = [undefined, 'speaking', 'utteranceEnded'] as const;
    const waits = [
      0,
      1,
      GUARD_MS - 1,
      GUARD_MS,
      QUIET_MS - 1,
      QUIET_MS,
      REPLAY_HOLD_LIMIT_MS - 1,
      REPLAY_HOLD_LIMIT_MS,
    ];
    // A 2 ends the confirmation at once; it is left out so that the walks stay pending longer.
    const keys = DTMF_KEYS.filter((key) => key !== '2');
    let armings = 0;
    let consented = 0;
    let withheldSaid = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const random = seeded(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const fx = speechFixture();
      fx.readback = '';
      /** When the tracker was first told that each utterance finished. */
      const finishedAt = new Map<UtteranceId, number>();
      const seenArmed = new Set<string>();
      fx.gate.begin(withholding(fx));
      for (let step = 0; step < 300; step += 1) {
        const roll = random();
        if (roll < 0.25) {
          const key = pick(keys);
          const before = fx.gate.pending();
          const count = consentsIn(fx).length;
          const result = fx.gate.key(key);
          if (consentsIn(fx).length > count) {
            consented += 1;
            expect(before?.state).toBe('armed');
            expect(key).toBe('1');
            expect(result).toBe('consented');
          } else {
            expect(result).not.toBe('consented');
          }
        } else if (roll < 0.37) {
          const before = fx.current();
          fx.gate.interrupted(pick(signals));
          // Speech while no readback is in flight is never an interrupted readback.
          if (before.utteranceId === null) {
            expect(fx.current().interruptions).toBe(before.interruptions);
          }
        } else if (roll < 0.52) {
          fx.scheduler.advanceBy(pick(waits));
        } else if (roll < 0.67) {
          sendChecked(fx);
        } else if (roll < 0.82) {
          // The tracker says something sent finished: the reading in flight, or anything else.
          const inFlight = fx.gate.pending()?.utteranceId ?? null;
          const sentIds = fx.sent.map((line) => line.id);
          const id =
            inFlight !== null && sentIds.includes(inFlight) && random() < 0.6
              ? inFlight
              : sentIds.length > 0
                ? pick(sentIds)
                : null;
          if (id !== null) {
            if (!finishedAt.has(id)) finishedAt.set(id, fx.scheduler.now());
            fx.finish(id);
          }
        } else if (roll < 0.87) {
          if (fx.sent.length > 0) fx.cutOff(pick(fx.sent).id);
        } else if (roll < 0.95) {
          // The bill can be checked again, or no longer: the readback's words come and go.
          fx.readback = fx.readback === '' ? READBACK : '';
        } else {
          fx.gate.begin(withholding(fx));
        }
        // A confirmation that consented or expired is followed by a new request.
        if (fx.gate.pending() === null) fx.gate.begin(withholding(fx));
        const after = fx.current();
        if (after.state === 'armed') {
          const id = after.utteranceId;
          expect(id).not.toBeNull();
          const armedBy = `${after.id}:${String(id)}`;
          if (!seenArmed.has(armedBy)) {
            // Newly armed: by a reading that went out with words and that the tracker says
            // finished, a guard window ago or more.
            seenArmed.add(armedBy);
            armings += 1;
            expect(fx.sent.find((line) => line.id === id)?.text).toBe(READBACK);
            expect(fx.tracker.answer(id!)).toBe('finished');
            expect(fx.scheduler.now()).toBeGreaterThanOrEqual(finishedAt.get(id!)! + GUARD_MS);
          }
        }
      }
      withheldSaid += fx.texts().filter((text) => text === WITHHELD).length;
      expectEachEndedOnceIn(fx);
    }
    // The walks armed, consented and passed through readings that rendered to no words.
    expect(armings).toBeGreaterThan(0);
    expect(consented).toBeGreaterThan(0);
    expect(withheldSaid).toBeGreaterThan(0);
  });

  it('[T06] consent gate: seeded random walks under the event and fail-closed trackers after readings that render to no words never arm and never consent', () => {
    const signals = [undefined, 'speaking', 'utteranceEnded'] as const;
    const waits = [0, 1, GUARD_MS, QUIET_MS, REPLAY_HOLD_LIMIT_MS];
    let withheldSaid = 0;
    for (const tracker of ['event', 'fail-closed'] as const) {
      for (let seed = 1; seed <= 20; seed += 1) {
        const random = seeded(seed);
        const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
        const fx = speechFixture({ tracker });
        fx.readback = '';
        fx.gate.begin(withholding(fx));
        for (let step = 0; step < 200; step += 1) {
          const roll = random();
          if (roll < 0.4) {
            const before = fx.current();
            const queued = fx.queued.length;
            const key = pick(DTMF_KEYS);
            const result = fx.gate.key(key);
            expect(result).not.toBe('consented');
            // With no readback in flight there is nothing to re-prompt for: only 7 reads.
            if (before.utteranceId === null && key !== '7') {
              expect(result).not.toBe('reprompted');
              expect(fx.queued).toHaveLength(queued);
            }
          } else if (roll < 0.55) {
            fx.gate.interrupted(pick(signals));
          } else if (roll < 0.7) {
            fx.scheduler.advanceBy(pick(waits));
          } else if (roll < 0.88) {
            sendChecked(fx);
          } else if (roll < 0.95) {
            fx.readback = fx.readback === '' ? READBACK : '';
          } else {
            fx.gate.begin(withholding(fx));
          }
          if (fx.gate.pending() === null) fx.gate.begin(withholding(fx));
          expect(fx.current().state).not.toBe('armed');
        }
        expect(consentsIn(fx)).toEqual([]);
        withheldSaid += fx.texts().filter((text) => text === WITHHELD).length;
        expectEachEndedOnceIn(fx);
      }
    }
    expect(withheldSaid).toBeGreaterThan(0);
  });

  it('[T06] consent gate: a hold works the same after a reading that rendered to no words: a discarded 1 ends it, a 7 that reads again ends it, and the reading tried again after speech leaves it', () => {
    const arm = (fx: SpeechFixture): void => {
      const reading = fx.current().utteranceId;
      if (reading === null) throw new Error('no reading in flight');
      fx.finish(reading);
      fx.scheduler.advanceBy(GUARD_MS);
      expect(fx.current().state).toBe('armed');
    };

    // A 1 that is discarded while held ends the hold.
    const pressed = withheldFixture();
    pressed.gate.heard(freshTurn());
    expect(pressed.gate.key('1')).toBe('discarded');
    pressed.gate.interrupted('speaking');
    pressed.readback = READBACK;
    pressed.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    pressed.flush();
    arm(pressed);
    expect(pressed.gate.key('1')).toBe('consented');

    // A 7 that has the reading read again ends the hold.
    const repeated = withheldFixture();
    repeated.gate.heard(freshTurn());
    repeated.readback = READBACK;
    expect(repeated.gate.key('7')).toBe('repeating');
    repeated.flush();
    arm(repeated);
    expect(repeated.gate.key('1')).toBe('consented');

    // The reading tried again after speech leaves the hold: once it armed, a 1 is held, and has the
    // question read again.
    const retried = withheldFixture();
    retried.gate.heard(freshTurn());
    retried.gate.interrupted('utteranceEnded');
    retried.readback = READBACK;
    retried.scheduler.advanceBy(QUIET_MS);
    retried.flush();
    arm(retried);
    const mark = retried.sent.length;
    expect(retried.gate.key('1')).toBe('held');
    expect(retried.gate.key('1')).toBe('discarded');
    retried.flush();
    expect(textsSince(retried, mark)).toEqual([NOT_COUNTED, READBACK]);
    expect(retried.gate.key('1')).toBe('discarded');
    expect(consentsIn(retried)).toEqual([]);
    arm(retried);
    expect(retried.gate.key('1')).toBe('consented');
    expect(consentsIn(retried)).toHaveLength(1);
  });
});

describe('[T06] consent gate: keys after a reading that rendered to no words', () => {
  it('[T06] consent gate: after a reading rendered to no words, 7 has it read again under the scripted, event and fail-closed trackers: with no words again it is still not in flight, and with words it goes out in full', () => {
    for (const tracker of TRACKERS) {
      const fx = withheldFixture({ tracker });
      let mark = fx.sent.length;
      expect(fx.gate.key('7')).toBe('repeating');
      fx.flush();
      expect(textsSince(fx, mark)).toEqual([WITHHELD]);
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });

      mark = fx.sent.length;
      fx.readback = READBACK;
      expect(fx.gate.key('7')).toBe('repeating');
      const reading = inFlight(fx);
      fx.flush();
      expect(fx.sent.slice(mark)).toEqual([{ id: reading, text: READBACK }]);
      expect(fx.current()).toMatchObject({
        state: 'reading',
        utteranceId: reading,
        interruptions: 0,
      });
      if (tracker === 'scripted') finishThenConsent(fx);
      expectEachEndedOnceIn(fx);
    }
  });

  it('[T06] consent gate: after a reading rendered to no words, 1, 0, 3 to 6, 8, 9 and the hash key are discarded under every tracker: nothing is read or said, also once the words are back', () => {
    expect(OTHER_KEYS).toEqual(['0', '1', '3', '4', '5', '6', '8', '9', '#']);
    for (const tracker of TRACKERS) {
      const fx = withheldFixture({ tracker });
      const queued = fx.queued.length;
      for (const key of OTHER_KEYS) expect(fx.gate.key(key)).toBe('discarded');
      // Words are there again; still only a reading read again can be in flight.
      fx.readback = READBACK;
      for (const key of OTHER_KEYS) expect(fx.gate.key(key)).toBe('discarded');
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      fx.flush();
      expect(fx.queued).toHaveLength(queued);
      expect(fx.texts()).toEqual([WITHHELD]);
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
      expect(fx.effects).toEqual([]);
    }
  });

  it('[T06] consent gate: after a reading rendered to no words, the star key is released and 2 cancels, under every tracker, and nothing more is said', () => {
    for (const tracker of TRACKERS) {
      const fx = withheldFixture({ tracker });
      const queued = fx.queued.length;
      expect(fx.gate.key('*')).toBe('released');
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
      expect(fx.gate.key('2')).toBe('cancelled');
      expect(fx.gate.pending()).toBeNull();
      expect(endingsIn(fx)).toEqual(['cancelled']);
      fx.scheduler.advanceBy(DRAFT_LIFE_MS);
      fx.flush();
      expect(fx.queued).toHaveLength(queued);
      expect(fx.scheduler.pendingCount()).toBe(0);
    }
  });

  it('[T06] consent gate: when the replays had stopped and the reading after a 7 rendered to no words, the hash key is released, 1 and the other digits are discarded, 7 reads it again and 2 cancels', () => {
    const fx = stoppedThenWithheld();
    const queued = fx.queued.length;
    expect(fx.gate.key('1')).toBe('discarded');
    for (const key of OTHER_KEYS.filter((other) => other !== '#')) {
      expect(fx.gate.key(key)).toBe('discarded');
    }
    expect(fx.gate.key('#')).toBe('released');
    expect(fx.gate.key('*')).toBe('released');
    expect(fx.queued).toHaveLength(queued);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });

    const mark = fx.sent.length;
    fx.readback = READBACK;
    expect(fx.gate.key('7')).toBe('repeating');
    const reading = inFlight(fx);
    fx.flush();
    expect(fx.sent.slice(mark)).toEqual([{ id: reading, text: READBACK }]);
    expect(consentsIn(fx)).toEqual([]);
    finishThenConsent(fx);

    const cancelled = stoppedThenWithheld();
    expect(cancelled.gate.key('2')).toBe('cancelled');
    expect(endingsIn(cancelled)).toEqual(['cancelled']);
  });
});

describe('[T06] consent gate: caller speech after a reading that rendered to no words', () => {
  it('[T06] consent gate: after a reading rendered to no words, caller speech with any signal never raises the count of interrupted readbacks, also after three utterances, and the stopped line is never said', () => {
    for (const signal of SIGNALS) {
      // Three utterances in a row, before any wait ends: one try of the reading after them.
      const quick = withheldFixture();
      for (let count = 0; count < MAX_INTERRUPTED_READBACKS; count += 1) {
        quick.gate.interrupted(signal);
        expect(quick.current()).toMatchObject({
          state: 'reading',
          utteranceId: null,
          interruptions: 0,
        });
      }
      quick.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      quick.flush();
      expect(quick.texts()).toEqual([WITHHELD, WITHHELD]);
      expect(quick.current()).toMatchObject({ utteranceId: null, interruptions: 0 });

      // Four utterances with the wait run out after each: each try again has no words.
      const slow = withheldFixture();
      for (let count = 0; count <= MAX_INTERRUPTED_READBACKS; count += 1) {
        slow.gate.interrupted(signal);
        expect(slow.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
        slow.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        slow.flush();
        expect(slow.current()).toMatchObject({
          state: 'reading',
          utteranceId: null,
          interruptions: 0,
        });
      }
      // Once for the first reading and once for each try after it; never the stopped line.
      expect(slow.texts()).toEqual(
        Array.from({ length: MAX_INTERRUPTED_READBACKS + 2 }, () => WITHHELD),
      );
    }
  });

  it('[T06] consent gate: after a reading rendered to no words, the reading is tried again when the wait ends: the hold limit after speaking or no signal, the quiet window after the utterance ended, the quiet window after speaking too when it is longer; each signal starts the wait again', () => {
    const LONG_QUIET_MS = REPLAY_HOLD_LIMIT_MS + 1_000;
    const cases = [
      { signal: undefined, quietMs: QUIET_MS, waitMs: REPLAY_HOLD_LIMIT_MS },
      { signal: 'speaking', quietMs: QUIET_MS, waitMs: REPLAY_HOLD_LIMIT_MS },
      { signal: 'utteranceEnded', quietMs: QUIET_MS, waitMs: QUIET_MS },
      { signal: undefined, quietMs: LONG_QUIET_MS, waitMs: LONG_QUIET_MS },
      { signal: 'speaking', quietMs: LONG_QUIET_MS, waitMs: LONG_QUIET_MS },
      { signal: 'utteranceEnded', quietMs: LONG_QUIET_MS, waitMs: LONG_QUIET_MS },
    ] as const;
    for (const { signal, quietMs, waitMs } of cases) {
      const fx = withheldFixture({ quietMs });
      fx.readback = READBACK;
      const queued = fx.queued.length;
      fx.gate.interrupted(signal);
      fx.scheduler.advanceBy(waitMs - 1);
      expect(fx.queued).toHaveLength(queued);
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
      fx.scheduler.advanceBy(1);
      const reading = inFlight(fx);
      const mark = fx.sent.length;
      fx.flush();
      expect(fx.sent.slice(mark)).toEqual([{ id: reading, text: READBACK }]);
      expect(fx.current()).toMatchObject({
        state: 'reading',
        utteranceId: reading,
        interruptions: 0,
      });
      finishThenConsent(fx);
    }

    const fx = withheldFixture();
    fx.readback = READBACK;
    const queued = fx.queued.length;
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS - 1);
    expect(fx.queued).toHaveLength(queued);
    fx.scheduler.advanceBy(1);
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD, READBACK]);
    finishThenConsent(fx);
  });

  it('[T06] consent gate: when the reading tried again after speech still renders to no words, the words for that case are said again and nothing arms; a later try with words is read in full and arms', () => {
    const fx = withheldFixture();
    expect(fx.texts()).toEqual([WITHHELD]);
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS);
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD, WITHHELD]);
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
    for (const line of fx.sent) fx.finish(line.id);
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null });
    expect(fx.gate.key('1')).toBe('discarded');

    fx.readback = READBACK;
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD, WITHHELD, READBACK]);
    finishThenConsent(fx);
  });

  it('[T06] consent gate: when the replays had stopped and the reading after a 7 rendered to no words, speech has the reading tried again after the wait: the stopped line is not said again and the count stays', () => {
    for (const signal of SIGNALS) {
      const fx = stoppedThenWithheld();
      let mark = fx.sent.length;
      fx.gate.interrupted(signal);
      expect(fx.current()).toMatchObject({
        utteranceId: null,
        interruptions: MAX_INTERRUPTED_READBACKS,
      });
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      fx.flush();
      expect(textsSince(fx, mark)).toEqual([WITHHELD]);
      expect(fx.current()).toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: MAX_INTERRUPTED_READBACKS,
      });

      mark = fx.sent.length;
      fx.readback = READBACK;
      fx.gate.interrupted(signal);
      fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      const reading = inFlight(fx);
      fx.flush();
      expect(fx.sent.slice(mark)).toEqual([{ id: reading, text: READBACK }]);
      expect(fx.current()).toMatchObject({ interruptions: MAX_INTERRUPTED_READBACKS });
      finishThenConsent(fx);
      expect(fx.texts().filter((text) => text === STOPPED)).toHaveLength(1);
    }
  });
});

describe('[T06] consent gate: the words said in place of a reading that rendered to no words', () => {
  it('[T06] consent gate: the words for a reading with no words are said once for each reading that renders to no words, in the words the request gives, and never for keys, waits or finishes', () => {
    const fx = speechFixture();
    fx.readback = '';
    fx.gate.begin(withholding(fx));
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD]);
    for (const key of OTHER_KEYS) fx.gate.key(key);
    for (const line of fx.sent) fx.finish(line.id);
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD]);

    // A 7 whose reading renders to no words: said once more.
    expect(fx.gate.key('7')).toBe('repeating');
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD, WITHHELD]);

    // The reading tried again after speech, with no words: once more, as the request words it now.
    const reworded = 'Your request cannot be read back yet. Nothing was sent.';
    fx.withheld = reworded;
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS);
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD, WITHHELD, reworded]);
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
  });

  it('[T06] consent gate: the words for a reading with no words never arm the confirmation, even once the tracker says they finished and the guard window passed', () => {
    const fx = withheldFixture();
    const line = fx.sent.find((sent) => sent.text === WITHHELD);
    if (line === undefined) throw new Error('the words were not said');
    fx.finish(line.id);
    expect(fx.tracker.answer(line.id)).toBe('finished');
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null });
    expect(fx.gate.key('1')).toBe('discarded');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null });
    expect(fx.gate.key('1')).toBe('discarded');
    expect(fx.effects).toEqual([]);
  });

  it('[T06] consent gate: the words for a reading with no words that are still waiting when a later reading starts are dropped and never said: after a 7 and after the wait for speech', () => {
    const starts: readonly ((fx: SpeechFixture) => void)[] = [
      (fx) => {
        expect(fx.gate.key('7')).toBe('repeating');
      },
      (fx) => {
        fx.gate.interrupted('utteranceEnded');
        fx.scheduler.advanceBy(QUIET_MS);
      },
      (fx) => {
        fx.gate.interrupted('speaking');
        fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      },
    ];
    for (const start of starts) {
      // The later reading has words: it alone is said.
      const fx = speechFixture();
      fx.readback = '';
      fx.gate.begin(withholding(fx));
      fx.sendNext();
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null });
      const mark = fx.sent.length;
      fx.readback = READBACK;
      start(fx);
      const reading = inFlight(fx);
      fx.flush();
      expect(fx.sent.slice(mark)).toEqual([{ id: reading, text: READBACK }]);
      finishThenConsent(fx);

      // The later reading has no words either: only its own words for that case are said.
      const again = speechFixture();
      again.readback = '';
      again.gate.begin(withholding(again));
      again.sendNext();
      expect(again.current()).toMatchObject({ state: 'reading', utteranceId: null });
      const from = again.sent.length;
      start(again);
      again.flush();
      expect(textsSince(again, from)).toEqual([WITHHELD]);
      expect(again.current()).toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: 0,
      });
    }
  });

  it('[T06] consent gate: the words for a reading with no words that are still waiting when the confirmation ends are dropped and never said: on 2, an end from outside, expiry, the call stopping and a new confirmation', () => {
    const ends: readonly {
      readonly reason: ConfirmationEndReason;
      readonly end: (fx: SpeechFixture) => void;
      readonly after: readonly string[];
    }[] = [
      {
        reason: 'cancelled',
        end: (fx) => {
          expect(fx.gate.key('2')).toBe('cancelled');
        },
        after: [],
      },
      { reason: 'paused', end: (fx) => fx.gate.end('paused'), after: [] },
      { reason: 'callEnded', end: (fx) => fx.gate.end('callEnded'), after: [] },
      { reason: 'expired', end: (fx) => fx.scheduler.advanceBy(DRAFT_LIFE_MS), after: [] },
      { reason: 'callEnded', end: (fx) => fx.gate.stop('ending'), after: [] },
      { reason: 'callEnded', end: (fx) => fx.gate.stop('over'), after: [] },
      {
        reason: 'replaced',
        end: (fx) => {
          fx.gate.begin(fx.request());
        },
        after: [READBACK],
      },
    ];
    for (const { reason, end, after } of ends) {
      const fx = speechFixture();
      fx.readback = '';
      fx.gate.begin(withholding(fx));
      fx.sendNext();
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null });
      const mark = fx.sent.length;
      fx.readback = READBACK;
      end(fx);
      fx.flush();
      expect(endingsIn(fx)).toEqual([reason]);
      expect(textsSince(fx, mark)).toEqual(after);
    }
  });

  it('[T06] consent gate: without words for that case, or when they render to no words, nothing is said in place of a reading with no words; still no readback is in flight, speech does not count, and 7 reads it again', () => {
    const opens: readonly ((fx: SpeechFixture) => void)[] = [
      (fx) => {
        fx.gate.begin(fx.request());
      },
      (fx) => {
        fx.withheld = '';
        fx.gate.begin(withholding(fx));
      },
    ];
    for (const open of opens) {
      const fx = speechFixture();
      fx.readback = '';
      open(fx);
      fx.flush();
      expect(fx.sent).toEqual([]);
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });
      for (const key of OTHER_KEYS) expect(fx.gate.key(key)).toBe('discarded');
      for (let count = 0; count <= MAX_INTERRUPTED_READBACKS; count += 1) {
        fx.gate.interrupted('speaking');
        fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
        fx.flush();
        expect(fx.current()).toMatchObject({
          state: 'reading',
          utteranceId: null,
          interruptions: 0,
        });
      }
      expect(fx.sent).toEqual([]);

      fx.readback = READBACK;
      expect(fx.gate.key('7')).toBe('repeating');
      fx.flush();
      expect(fx.texts()).toEqual([READBACK]);
      finishThenConsent(fx);
    }
  });
});

describe('[T06] consent gate: only a rendering of the reading it waits on counts', () => {
  it('[T06] consent gate: a rendering of an older reading that was taken back when the caller spoke changes nothing, with or without words: the reading it waits on stays in flight and arms the confirmation', () => {
    const fx = speechFixture();
    fx.gate.begin(withholding(fx));
    const older = inFlight(fx);
    fx.gate.interrupted('utteranceEnded');
    fx.scheduler.advanceBy(QUIET_MS);
    const reading = inFlight(fx);
    expect(reading).not.toBe(older);
    const queued = fx.queued.length;
    const unchanged = { state: 'reading', utteranceId: reading, interruptions: 1 };

    renderAgain(fx, older);
    fx.readback = '';
    renderAgain(fx, older);
    expect(fx.queued).toHaveLength(queued);
    expect(fx.current()).toMatchObject(unchanged);

    fx.readback = READBACK;
    fx.flush();
    expect(fx.texts()).toEqual([READBACK]);
    fx.readback = '';
    renderAgain(fx, older);
    expect(fx.queued).toHaveLength(queued);
    expect(fx.current()).toMatchObject(unchanged);
    finishThenConsent(fx);
  });

  it('[T06] consent gate: a rendering of the reading that armed the confirmation, after 7 had it read again, changes nothing, with or without words', () => {
    const fx = speechFixture();
    fx.gate.begin(withholding(fx));
    fx.flush();
    const older = inFlight(fx);
    fx.finish(older);
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('armed');
    expect(fx.gate.key('7')).toBe('repeating');
    const reading = inFlight(fx);
    const queued = fx.queued.length;
    const unchanged = { state: 'reading', utteranceId: reading, interruptions: 0 };

    fx.readback = '';
    renderAgain(fx, older);
    fx.readback = READBACK;
    renderAgain(fx, older);
    expect(fx.queued).toHaveLength(queued);
    expect(fx.current()).toMatchObject(unchanged);

    fx.flush();
    expect(fx.texts()).toEqual([READBACK, READBACK]);
    fx.readback = '';
    renderAgain(fx, older);
    expect(fx.queued).toHaveLength(queued);
    expect(fx.current()).toMatchObject(unchanged);
    finishThenConsent(fx);
  });

  it('[T06] consent gate: a rendering of the reading before a re-prompt changes nothing, with or without words: a key still re-prompts for the reading in flight', () => {
    for (const tracker of ['event', 'fail-closed'] as const) {
      const fx = speechFixture({ tracker });
      fx.gate.begin(withholding(fx));
      fx.flush();
      const older = inFlight(fx);
      expect(fx.gate.key('5')).toBe('reprompted');
      const reading = inFlight(fx);
      const unchanged = { state: 'reading', utteranceId: reading, interruptions: 0 };

      fx.readback = '';
      renderAgain(fx, older);
      expect(fx.current()).toMatchObject(unchanged);
      fx.readback = READBACK;
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, UNCERTAIN, READBACK]);
      fx.readback = '';
      renderAgain(fx, older);
      expect(fx.current()).toMatchObject(unchanged);
      expect(fx.gate.key('5')).toBe('reprompted');
    }
  });

  it('[T06] consent gate: a rendering of an older reading while a later one rendered to no words changes nothing: nothing more is said, no readback is in flight, and the older one finishing arms nothing', () => {
    const fx = speechFixture();
    fx.gate.begin(withholding(fx));
    fx.flush();
    const older = inFlight(fx);
    fx.gate.interrupted('utteranceEnded');
    fx.readback = '';
    fx.scheduler.advanceBy(QUIET_MS);
    fx.flush();
    expect(fx.texts()).toEqual([READBACK, WITHHELD]);
    const unchanged = { state: 'reading', utteranceId: null, interruptions: 1 };
    expect(fx.current()).toMatchObject(unchanged);

    const queued = fx.queued.length;
    renderAgain(fx, older);
    fx.readback = READBACK;
    renderAgain(fx, older);
    fx.flush();
    expect(fx.queued).toHaveLength(queued);
    expect(fx.texts()).toEqual([READBACK, WITHHELD]);
    expect(fx.current()).toMatchObject(unchanged);

    fx.finish(older);
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current()).toMatchObject(unchanged);
    expect(fx.gate.key('1')).toBe('discarded');
    expect(fx.effects).toEqual([]);
  });

  it('[T06] consent gate: a second rendering of the reading in flight, after it went out with words, changes nothing, even with no words: it stays in flight and arms the confirmation once it finished', () => {
    const fx = speechFixture();
    fx.gate.begin(withholding(fx));
    fx.flush();
    const reading = inFlight(fx);
    const queued = fx.queued.length;
    fx.readback = '';
    renderAgain(fx, reading);
    expect(fx.queued).toHaveLength(queued);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: reading,
      interruptions: 0,
    });
    fx.flush();
    expect(fx.texts()).toEqual([READBACK]);
    finishThenConsent(fx);
  });

  it('[T06] consent gate: a second rendering of a reading that rendered to no words says nothing more and changes nothing, even with words; 7 still reads it again', () => {
    const fx = withheldFixture();
    const reading = fx.opened[0]?.utteranceId ?? null;
    if (reading === null) throw new Error('no reading was queued');
    const queued = fx.queued.length;
    const unchanged = { state: 'reading', utteranceId: null, interruptions: 0 };

    renderAgain(fx, reading);
    fx.flush();
    expect(fx.queued).toHaveLength(queued);
    expect(fx.texts()).toEqual([WITHHELD]);
    expect(fx.current()).toMatchObject(unchanged);

    fx.readback = READBACK;
    renderAgain(fx, reading);
    fx.flush();
    expect(fx.queued).toHaveLength(queued);
    expect(fx.texts()).toEqual([WITHHELD]);
    expect(fx.current()).toMatchObject(unchanged);

    expect(fx.gate.key('7')).toBe('repeating');
    fx.flush();
    expect(fx.texts()).toEqual([WITHHELD, READBACK]);
    finishThenConsent(fx);
  });
});

describe('[T06] consent gate: the re-prompt when its reading renders to no words', () => {
  it('[T06] consent gate: when it cannot be told whether the reading finished, a key re-prompts as before; when the new reading renders to no words, keys get no further re-prompt, speech does not count, the reading is tried again after the wait, and 7 reads it again', () => {
    for (const tracker of ['event', 'fail-closed'] as const) {
      const fx = speechFixture({ tracker });
      fx.gate.begin(withholding(fx));
      fx.flush();
      expect(fx.gate.key('5')).toBe('reprompted');
      fx.readback = '';
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, UNCERTAIN, WITHHELD]);
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });

      const queued = fx.queued.length;
      for (const key of OTHER_KEYS) expect(fx.gate.key(key)).toBe('discarded');
      fx.flush();
      expect(fx.queued).toHaveLength(queued);

      fx.gate.interrupted('utteranceEnded');
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: 0 });
      fx.scheduler.advanceBy(QUIET_MS);
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, UNCERTAIN, WITHHELD, WITHHELD]);
      expect(fx.current()).toMatchObject({ state: 'reading', utteranceId: null, interruptions: 0 });

      fx.readback = READBACK;
      expect(fx.gate.key('7')).toBe('repeating');
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, UNCERTAIN, WITHHELD, WITHHELD, READBACK]);
      // With a reading with words in flight again, a key re-prompts as before.
      const mark = fx.sent.length;
      expect(fx.gate.key('1')).toBe('reprompted');
      fx.flush();
      expect(textsSince(fx, mark)).toEqual([UNCERTAIN, READBACK]);
      expect(consentsIn(fx)).toEqual([]);
    }
  });
});

describe('[T06] consent gate: a reading with words behaves as before', () => {
  it('[T06] consent gate: with a reading with words in flight, keys behave as before: discarded under the scripted tracker, a re-prompt under the event and fail-closed trackers, and the hash key discarded after the replays stopped and a 7', () => {
    const fx = speechFixture();
    fx.gate.begin(withholding(fx));
    fx.flush();
    const reading = inFlight(fx);
    for (const key of ['7', ...OTHER_KEYS] as const) expect(fx.gate.key(key)).toBe('discarded');
    fx.flush();
    expect(fx.texts()).toEqual([READBACK]);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: reading,
      interruptions: 0,
    });

    for (const tracker of ['event', 'fail-closed'] as const) {
      const live = speechFixture({ tracker });
      live.gate.begin(withholding(live));
      live.flush();
      expect(live.gate.key('7')).toBe('reprompted');
      live.flush();
      expect(live.gate.key('#')).toBe('reprompted');
      live.flush();
      expect(live.texts()).toEqual([READBACK, UNCERTAIN, READBACK, UNCERTAIN, READBACK]);
    }

    const stopped = speechFixture();
    stopped.gate.begin(withholding(stopped));
    stopReplays(stopped);
    expect(stopped.gate.key('7')).toBe('repeating');
    stopped.flush();
    expect(stopped.texts()).toEqual([STOPPED, READBACK]);
    expect(stopped.gate.key('#')).toBe('discarded');
    expect(stopped.gate.key('7')).toBe('discarded');
    expect(stopped.current()).toMatchObject({
      state: 'reading',
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
    finishThenConsent(stopped);
  });

  it('[T06] consent gate: speech over a reading with words in flight counts as before: three interrupted readbacks, then the stopped line once, and no more', () => {
    const fx = speechFixture();
    fx.gate.begin(withholding(fx));
    for (let count = 1; count <= MAX_INTERRUPTED_READBACKS; count += 1) {
      fx.flush();
      fx.gate.interrupted('utteranceEnded');
      expect(fx.current()).toMatchObject({ utteranceId: null, interruptions: count });
      fx.scheduler.advanceBy(QUIET_MS);
    }
    fx.flush();
    expect(fx.texts()).toEqual([READBACK, READBACK, READBACK, STOPPED]);
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    fx.flush();
    expect(fx.texts()).toEqual([READBACK, READBACK, READBACK, STOPPED]);
    expect(fx.current()).toMatchObject({
      state: 'reading',
      utteranceId: null,
      interruptions: MAX_INTERRUPTED_READBACKS,
    });
  });

  it('[T06] consent gate: a reading with words is said in full each time, and the words for a reading with no words are never said', () => {
    const fx = speechFixture();
    fx.gate.begin(withholding(fx));
    fx.flush();
    fx.gate.interrupted('speaking');
    fx.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    fx.flush();
    fx.finish(inFlight(fx));
    fx.scheduler.advanceBy(GUARD_MS);
    expect(fx.current().state).toBe('armed');
    expect(fx.gate.key('7')).toBe('repeating');
    fx.flush();
    finishThenConsent(fx);
    expect(fx.texts()).toEqual([READBACK, READBACK, READBACK]);
  });

  it('[T06] consent gate: when it cannot be told whether a reading with words finished, a key re-prompts as before: the uncertain line, then the reading again, each time', () => {
    for (const tracker of ['event', 'fail-closed'] as const) {
      const fx = speechFixture({ tracker });
      fx.gate.begin(withholding(fx));
      fx.flush();
      expect(fx.gate.key('1')).toBe('reprompted');
      fx.flush();
      expect(fx.gate.key('9')).toBe('reprompted');
      fx.flush();
      expect(fx.texts()).toEqual([READBACK, UNCERTAIN, READBACK, UNCERTAIN, READBACK]);
      expect(fx.current()).toMatchObject({
        state: 'reading',
        utteranceId: fx.sent.at(-1)?.id,
        interruptions: 0,
      });
    }
  });
});
