import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLogger } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { createEventPlaybackTracker, createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  keyPress,
  piece,
  prompt,
  sentencesOf,
  type Wire,
} from '../playback/test-support.js';
import type { CallFlow, CallSession, PlaybackTracker, UtteranceId } from '../types.js';
import { createCallSession } from './call-session.js';

/*
 * An early key is never consent, from the platform's messages to the consent gate, with the real
 * session, gate, speech queue and tracker (docs/FEATURES.md, F08; docs/TEST_PLAN.md, T06).
 *
 * The platform is a model of the live one: it plays what the session sends, reports it in the
 * orders and about as far apart as live calls have shown, and cuts it off for a key or for the
 * caller's voice. It knows what the caller has heard and when each key was pressed, so a consent can
 * be held against that: the reading it was given for must have been heard to its end before.
 */

const GUARD_MS = 300;
const READBACK =
  'Ask the cashier to change two packets to one? Nothing was sent yet. Press 1 after the prompt.';
const UNCERTAIN = 'I could not tell that you heard all of it. Nothing was sent.';

/** How long a message takes between the session and the platform, each way. */
const LATENCY_MS = 40;
/** From the first line the platform takes in silence to its first audio. */
const OPENING_MS = 255;
const MS_PER_CHARACTER = 55;

/** One message of a call that does not come as it should: which one, counted from the first, and how. */
interface Fault {
  readonly at: number;
  readonly how: 'missing' | 'twice' | 'late' | Wire | ((wire: Wire) => Wire);
}

interface Platform {
  /** The session sends a text. */
  take(text: string): void;
  press(digit: string): void;
  speak(): void;
  /** When the audio that is known of ends; null in silence. */
  endsAt(): number | null;
  /** For each text taken, in order: when the caller had heard it to its end. */
  readonly heardAt: ReadonlyMap<number, number>;
  /** When each message was given out, before it travelled to the session. */
  readonly given: readonly number[];
}

function createPlatform(options: {
  readonly scheduler: FakeScheduler;
  readonly deliver: (wire: Wire, givenAt: number) => void;
  readonly fault: Fault | null;
  /**
   * Whether a key pressed in silence cuts off lines whose audio has not begun. Live calls have not
   * shown it. In one of them keys pressed over speech also cut off lines waiting behind it.
   */
  readonly keyCutsWaiting: boolean;
}): Platform {
  const { scheduler, fault } = options;
  let pieces: { readonly words: string; readonly ends: number | null }[] = [];
  let taken = 0;
  let playing: { readonly since: number; readonly timer: TimerHandle } | null = null;
  let opening: TimerHandle | null = null;
  let cutting = false;
  let held: { readonly wire: Wire; readonly at: number } | null = null;
  const heardAt = new Map<number, number>();
  const given: number[] = [];

  const give = (wire: Wire): void => {
    const at = scheduler.now();
    given.push(at);
    const late = held;
    held = null;
    let out: Wire[] = [wire];
    if (fault !== null && given.length === fault.at) {
      const { how } = fault;
      if (how === 'missing') out = [];
      else if (how === 'twice') out = [wire, wire];
      else if (how === 'late') {
        held = { wire, at };
        out = [];
      } else out = [typeof how === 'function' ? how(wire) : how];
    }
    const all = [...out.map((each) => ({ wire: each, at })), ...(late === null ? [] : [late])];
    for (const each of all) {
      scheduler.schedule(LATENCY_MS, () => {
        options.deliver(each.wire, each.at);
      });
    }
  };

  const playNext = (): void => {
    const [current] = pieces;
    if (current === undefined) {
      playing = null;
      give(SPEECH_OFF);
      return;
    }
    const timer = scheduler.schedule(current.words.length * MS_PER_CHARACTER, () => {
      pieces.shift();
      if (current.ends !== null) heardAt.set(current.ends, scheduler.now());
      give(piece(current.words));
      playNext();
    });
    playing = { since: scheduler.now(), timer };
  };
  const openSoon = (): void => {
    if (pieces.length === 0 || opening !== null || playing !== null || cutting) return;
    opening = scheduler.schedule(OPENING_MS, () => {
      opening = null;
      give(SPEECH_ON);
      playNext();
    });
  };

  /** Cuts off what plays, and with `waiting` also what waits for its first audio. */
  const cut = (waiting: boolean): void => {
    if (playing !== null) {
      const played = Math.floor((scheduler.now() - playing.since) / MS_PER_CHARACTER);
      const part = (pieces[0]?.words ?? '').slice(0, played);
      playing.timer.cancel();
      playing = null;
      pieces = [];
      cutting = true;
      scheduler.schedule(3, () => give(SPEECH_OFF));
      scheduler.schedule(4, () => give(piece(part)));
      scheduler.schedule(5, () => {
        give(INTERRUPT);
        cutting = false;
        openSoon();
      });
    } else if (opening !== null && waiting) {
      opening.cancel();
      opening = null;
      pieces = [];
      scheduler.schedule(2, () => give(INTERRUPT));
    }
  };

  return {
    heardAt,
    given,
    take(text) {
      const line = taken;
      taken += 1;
      const sentences = sentencesOf(text);
      scheduler.schedule(LATENCY_MS, () => {
        pieces.push(
          ...sentences.map((words, index) => ({
            words,
            ends: index === sentences.length - 1 ? line : null,
          })),
        );
        openSoon();
      });
    },
    press(digit) {
      give(keyPress(digit));
      cut(options.keyCutsWaiting);
    },
    speak() {
      give(CALLER_ON);
      cut(true);
      scheduler.schedule(700, () => {
        give(CALLER_OFF);
        give(prompt('made up words'));
      });
    },
    endsAt() {
      if (playing === null) return null;
      const left = pieces.reduce((sum, { words }) => sum + words.length * MS_PER_CHARACTER, 0);
      return playing.since + left;
    },
  };
}

type Variant = 'event' | 'fail-closed';

interface Call {
  readonly scheduler: FakeScheduler;
  readonly platform: Platform;
  readonly session: CallSession;
  /** What the gate did with each key, and what the flow was told of the confirmation. */
  readonly told: string[];
  /** For each consent: when its key was pressed, and when its reading had been heard, if ever. */
  readonly consents: { readonly pressedAt: number; readonly heardAt: number | undefined }[];
  /** Opens a confirmation unless one is pending. */
  ask(): void;
}

const QUIET_LOGGER = createLogger({ destination: { write: () => undefined } });

function call(
  variant: Variant,
  options: { readonly fault?: Fault | null; readonly keyCutsWaiting?: boolean } = {},
): Call {
  const scheduler = createFakeScheduler(1_000_000);
  const told: string[] = [];
  const consents: { pressedAt: number; heardAt: number | undefined }[] = [];
  /** The utterances sent, in the order the platform takes their texts. */
  const lines: UtteranceId[] = [];
  let delivering = 0;
  const platform = createPlatform({
    scheduler,
    fault: options.fault ?? null,
    keyCutsWaiting: options.keyCutsWaiting ?? false,
    deliver: (wire, givenAt) => {
      delivering = givenAt;
      session.onMessage(inbound(wire));
    },
  });
  const inner =
    variant === 'event'
      ? createEventPlaybackTracker({ clock: scheduler, logger: QUIET_LOGGER })
      : createFailClosedPlaybackTracker();
  const tracker: PlaybackTracker = {
    ...inner,
    utteranceSent(utterance) {
      lines.push(utterance.id);
      inner.utteranceSent(utterance);
    },
  };
  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => UNCERTAIN,
      answerNotCounted: () => 'Nothing was sent yet.',
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => 'The message was interrupted three times, so nothing was sent.',
      feedLoss: () => 'There is a connection problem.',
    },
    started: () => undefined,
    key: () => undefined,
    digitsCollected: () => undefined,
    speech: ({ turn }, session) => {
      session.gate.understood(turn);
    },
    consented: ({ utteranceId }) => {
      told.push('consented');
      const line = utteranceId === null ? -1 : lines.indexOf(utteranceId);
      consents.push({ pressedAt: delivering, heardAt: platform.heardAt.get(line) });
    },
    confirmationEnded: () => undefined,
    gateKey: (result) => told.push(result),
    ended: () => undefined,
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: {
      handle: CallHandleSchema.parse('callhandle'),
      callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)),
    },
    port: {
      open: true,
      send: (message) => {
        if (message.type === 'text') platform.take(message.token);
        return true;
      },
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger: QUIET_LOGGER,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: 1_500, coalesceMs: 750 },
    tracker,
    flow,
  });
  session.start();
  return {
    scheduler,
    platform,
    session,
    told,
    consents,
    ask() {
      if (session.gate.pending() !== null) return;
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
        targetVersion: VersionSchema.parse(5),
        currentTargetVersion: () => VersionSchema.parse(5),
        readback: () => READBACK,
        expiresAt: scheduler.now() + 45_000,
      });
    },
  };
}

describe('[T06] a key 1 at every moment of a readback, through the real session and gate', () => {
  /** When the platform gives out each message of one readback, and when its audio ends. */
  const quiet = call('event');
  const start = quiet.scheduler.now();
  quiet.ask();
  quiet.scheduler.advanceBy(20_000);
  const times = quiet.platform.given.map((at) => at - start);
  const end = (quiet.platform.heardAt.get(0) ?? Number.NaN) - start;

  /** Around every message, in the middle of every piece, and around the end of the guard window. */
  const moments = new Set([
    0,
    1,
    LATENCY_MS,
    ...times.flatMap((at, index) => [
      at - 1,
      at,
      at + 1,
      Math.floor((at + (times[index + 1] ?? at)) / 2),
    ]),
    ...[-100, -10, 2, 10, 100, 298, 299, 300, 301, 400, 5_000].map((ms) => end + ms),
  ]);

  it('[T06] the readback is played as on a live call: it opens, three pieces are reported, and it closes with the last', () => {
    expect(times).toHaveLength(5);
    expect(times.at(-1)).toBe(end);
    expect(quiet.session.gate.pending()?.state).toBe('armed');
  });

  it.each([
    { order: 'before', keyCutsWaiting: false },
    { order: 'before', keyCutsWaiting: true },
    { order: 'after', keyCutsWaiting: false },
  ])(
    '[T06] pressed $order whatever else happens at that time (cuts off waiting lines: $keyCutsWaiting): it consents only from the end of the guard window on, and otherwise the next fresh 1 does',
    ({ order, keyCutsWaiting }) => {
      let early = 0;
      for (const at of moments) {
        const c = call('event', { keyCutsWaiting });
        const press = (): void => c.platform.press('1');
        c.scheduler.schedule(at, () => {
          if (order === 'before') press();
          else c.scheduler.schedule(0, press);
        });
        c.ask();
        c.scheduler.advanceBy(at + LATENCY_MS + 10);
        const where = `pressed ${at - end} ms from the end`;
        if (at >= end + GUARD_MS) {
          expect(c.told, where).toEqual(['consented', 'consented']);
          continue;
        }
        early += 1;
        expect(c.consents, where).toEqual([]);
        // Before the end it cannot be told, so it is read again; in the guard window nothing is.
        const heardIt = at > end || (at === end && order === 'after');
        expect(c.told, where).toEqual([heardIt ? 'discarded' : 'reprompted']);
        // However it went on, a fresh key after the last reading was heard is the one consent.
        c.scheduler.advanceBy(25_000);
        c.platform.press('1');
        c.scheduler.advanceBy(1_000);
        expect(c.told.slice(1), where).toEqual(['consented', 'consented']);
        for (const { pressedAt, heardAt = Number.POSITIVE_INFINITY } of c.consents) {
          expect(pressedAt, where).toBeGreaterThanOrEqual(heardAt + GUARD_MS);
        }
      }
      expect(early).toBeGreaterThan(20);
    },
  );

  it('[T06] with the fail-closed tracker no key at any of these moments consents', () => {
    for (const at of moments) {
      const c = call('fail-closed');
      c.scheduler.schedule(at, () => c.platform.press('1'));
      c.ask();
      c.scheduler.advanceBy(20_000);
      c.platform.press('1');
      c.scheduler.advanceBy(1_000);
      expect(c.consents).toEqual([]);
      expect(c.told).toEqual(['reprompted', 'reprompted']);
    }
  });
});

/** A small deterministic generator, so that a failing call can be repeated from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

describe('[T06] keys at any time on generated calls, with a message that goes wrong', () => {
  /** What becomes of the one message. */
  const HOW: readonly Fault['how'][] = [
    'missing',
    'twice',
    'late',
    SPEECH_ON,
    SPEECH_OFF,
    INTERRUPT,
    CALLER_ON,
    PLATFORM_ERROR,
    piece(READBACK),
    piece('Press 1 after the prompt.'),
    (wire) => ({ ...wire, more: 1 }),
    (wire) => ({ ...wire, value: `${String(wire.value)} ` }),
    (wire) => ({ ...wire, name: 'somethingElse' }),
  ];

  function generated(variant: Variant, seed: number, faulty: boolean): Call {
    const random = seeded(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const fault = faulty ? { at: 1 + Math.floor(random() * 40), how: pick(HOW) } : null;
    const c = call(variant, { fault, keyCutsWaiting: random() < 0.5 });
    for (let step = 0; step < 24; step += 1) {
      if (random() < 0.6) c.ask();
      const end = c.platform.endsAt();
      // Mostly the caller waits for the end, and presses the key around it or around the end of the
      // guard window; sometimes they press or speak at any other time.
      if (end !== null && random() < 0.8) {
        const from = end - c.scheduler.now() + pick([-50, -1, 0, 1, 40, 299, 300, 301, 350, 900]);
        c.scheduler.advanceBy(Math.max(0, from));
        c.platform.press('1');
        continue;
      }
      c.scheduler.advanceBy(Math.floor(random() * 3_000));
      const roll = random();
      if (roll < 0.2) c.platform.press('1');
      else if (roll < 0.3) c.platform.press(pick(['7', '3', '*']));
      else if (roll < 0.4) c.platform.speak();
    }
    c.scheduler.advanceBy(10_000);
    return c;
  }

  const SEEDS = Array.from({ length: 300 }, (_, index) => index + 1);

  it('[T06] a consent is only ever given for a reading that had been heard to its end when its key was pressed', () => {
    for (const faulty of [false, true]) {
      let consents = 0;
      let refused = 0;
      for (const seed of SEEDS) {
        const c = generated('event', seed, faulty);
        refused += c.told.filter(
          (result) => result === 'reprompted' || result === 'discarded',
        ).length;
        for (const { pressedAt, heardAt } of c.consents) {
          consents += 1;
          const where = `seed ${seed}, ${faulty ? 'with' : 'without'} a fault`;
          if (heardAt === undefined) throw new Error(`${where}: never heard to its end`);
          // A key that is itself held up arrives later than it was pressed, so then only the order
          // is certain.
          const least = faulty ? heardAt : heardAt + GUARD_MS;
          if (pressedAt < least) throw new Error(`${where}: pressed ${least - pressedAt} ms early`);
        }
      }
      // The calls did reach both: many fresh keys that counted, and more early ones that did not.
      expect(consents, `${faulty}`).toBeGreaterThan(200);
      expect(refused, `${faulty}`).toBeGreaterThan(consents);
    }
  });

  it('[T06] with the fail-closed tracker the same calls give no consent at all', () => {
    for (const seed of SEEDS.slice(0, 60)) {
      expect(generated('fail-closed', seed, seed % 2 === 0).consents, `seed ${seed}`).toEqual([]);
    }
  });
});
