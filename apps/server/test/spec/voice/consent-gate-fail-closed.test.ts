import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type { PlaybackTracker } from '../../../src/voice/session/index.js';
import { DTMF_KEYS, type DtmfKey, type RelayCallMessage } from '../../../src/voice/twilio/types.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  INTERRUPT_MESSAGE,
  QUIET_MS,
  READBACK_A,
  UNCERTAIN_LINE,
  draftRequest,
  failClosedHarness,
  interruptCall,
  openDraftA,
  pendingOf,
  press,
  promptMessage,
  readbackInFlight,
  settle,
  target,
  utteranceOver,
  withdrawalRequest,
  type FlowSessionLike,
  type Harness,
} from './consent-harness.js';

type FailClosed = Harness<PlaybackTracker>;

describe('[T06] consent gate with the fail-closed tracker', () => {
  it('[T06] the readback is never known to have finished, so the gate never arms', () => {
    const h = failClosedHarness();
    const opened = openDraftA(h);
    const readback = readbackInFlight(h);
    expect(h.tracker.answer(readback)).toBe('unknown');

    for (let step = 0; step < 40; step += 1) h.scheduler.advanceBy(1000);

    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');
    expect(h.flow.consents).toEqual([]);
    // The gate never re-prompts on its own: only a key does.
    expect(h.port.count(UNCERTAIN_LINE)).toBe(0);
    expect(h.port.count(READBACK_A)).toBe(1);
  });

  it('[T06] a 1 after the readback sends nothing: the caller is told so and hears the readback again', () => {
    const h = failClosedHarness();
    const opened = openDraftA(h);
    const first = readbackInFlight(h);
    h.scheduler.advanceBy(8000);
    const before = h.port.messages.length;

    press(h, '1');

    expect(h.port.texts(before)).toEqual([UNCERTAIN_LINE, READBACK_A]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.keys).toEqual([]);
    expect(h.flow.endings).toEqual([]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.state).toBe('reading');
    expect(pending.interruptions).toBe(0);
    expect(pending.utteranceId).not.toBeNull();
    expect(pending.utteranceId).not.toBe(first);

    // However long the caller waits, a further 1 is answered the same way and sends nothing.
    h.scheduler.advanceBy(GUARD_MS * 20);
    const again = h.port.messages.length;
    press(h, '1');
    expect(h.port.texts(again)).toEqual([UNCERTAIN_LINE, READBACK_A]);
    expect(h.flow.consents).toEqual([]);
  });

  it('[T06] 7 and # during an uncertain readback are answered with the same re-prompt and end nothing', () => {
    const h = failClosedHarness();
    const opened = openDraftA(h);
    h.scheduler.advanceBy(8000);

    for (const key of ['7', '#'] as const) {
      const before = h.port.messages.length;
      press(h, key);
      expect(h.port.texts(before)).toEqual([UNCERTAIN_LINE, READBACK_A]);
    }
    expect(h.flow.endings).toEqual([]);
    expect(h.flow.keys).toEqual([]);
    expect(pendingOf(h).id).toBe(opened.id);
  });

  for (const phase of [
    'during the readback',
    'during the readback read again after a re-prompt',
    'in the wait after an interruption',
  ] as const) {
    it(`[T06] 2 ${phase} cancels the draft at once with no uncertain line, and a later 1 sends nothing`, () => {
      const h = failClosedHarness();
      const opened = openDraftA(h);
      if (phase === 'in the wait after an interruption') {
        h.scheduler.advanceBy(500);
        interruptCall(h);
        h.scheduler.advanceBy(100);
      } else {
        h.scheduler.advanceBy(8000);
        if (phase === 'during the readback read again after a re-prompt') {
          press(h, '1');
          expect(h.port.count(UNCERTAIN_LINE)).toBe(1);
          expect(h.port.count(READBACK_A)).toBe(2);
          h.scheduler.advanceBy(500);
        }
      }
      const before = h.port.messages.length;

      press(h, '2');
      expect(h.port.texts(before)).toEqual([]);
      expect(h.flow.reasons()).toEqual(['cancelled']);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.flow.gateKeys.at(-1)).toBe('cancelled');
      expect(h.flow.keys).toEqual([]);
      expect(h.session.gate.pending()).toBeNull();

      // No replay and no re-prompt follow, and a later 1 sends nothing.
      h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      press(h, '1');
      h.scheduler.advanceBy(GUARD_MS * 10);
      press(h, '1');
      expect(h.port.texts(before)).toEqual([]);
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toHaveLength(1);
    });
  }

  const INTERRUPTED_WAYS = [
    {
      way: 'an interrupt and then the final prompt of the same utterance',
      interrupt: (h: FailClosed) => {
        utteranceOver(h);
      },
      wait: QUIET_MS,
    },
    {
      way: 'a lone interrupt',
      interrupt: (h: FailClosed) => {
        interruptCall(h);
      },
      wait: HOLD_WAIT_MS,
    },
  ] as const;

  for (const { way, interrupt, wait } of INTERRUPTED_WAYS) {
    it(`[T06] after ${way} the readback is read again, nothing ever arms and a 1 never consents`, () => {
      const h = failClosedHarness();
      const opened = openDraftA(h);
      const first = readbackInFlight(h);
      h.scheduler.advanceBy(500);

      interrupt(h);
      let pending = pendingOf(h);
      expect(pending.interruptions).toBe(1);
      expect(pending.utteranceId).toBeNull();

      // A 1 during the wait is discarded: nothing is said and nothing is sent.
      h.scheduler.advanceBy(100);
      const before = h.port.messages.length;
      press(h, '1');
      expect(h.port.texts(before)).toEqual([]);
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.keys).toEqual([]);

      h.scheduler.advanceBy(wait - 100 - 1);
      expect(h.port.count(READBACK_A)).toBe(1);
      h.scheduler.advanceBy(1);
      expect(h.port.count(READBACK_A)).toBe(2);
      pending = pendingOf(h);
      expect(pending.id).toBe(opened.id);
      expect(pending.interruptions).toBe(1);
      expect(pending.utteranceId).not.toBeNull();
      expect(pending.utteranceId).not.toBe(first);

      for (let step = 0; step < 30; step += 1) {
        h.scheduler.advanceBy(1000);
        expect(pendingOf(h).state, `after ${String(step + 1)} s`).toBe('reading');
      }

      const again = h.port.messages.length;
      press(h, '1');
      expect(h.port.texts(again)).toEqual([UNCERTAIN_LINE, READBACK_A]);
      h.scheduler.advanceBy(GUARD_MS * 10);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toEqual([]);
      expect(pendingOf(h).state).toBe('reading');
    });
  }

  it('[T06] a withdrawal offer with the fail-closed tracker never withdraws', () => {
    const h = failClosedHarness();
    h.flow.onStarted = (session) => {
      session.gate.begin(withdrawalRequest(h.scheduler, { readback: 'Test offer: withdraw.' }));
    };
    h.session.start();
    settle(h);
    h.scheduler.advanceBy(5000);

    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS * 10);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(pendingOf(h).state).toBe('reading');
  });

  it('[T06] 2 during an uncertain withdrawal offer keeps the request: the offer ends as cancelled with no uncertain line, and a later 1 withdraws nothing', () => {
    const h = failClosedHarness();
    h.flow.onStarted = (session) => {
      session.gate.begin(withdrawalRequest(h.scheduler, { readback: 'Test offer: withdraw.' }));
    };
    h.session.start();
    settle(h);
    h.scheduler.advanceBy(5000);
    const opened = pendingOf(h);
    const before = h.port.messages.length;

    press(h, '2');
    expect(h.port.texts(before)).toEqual([]);
    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
    expect(h.flow.endings[0]?.confirmation.subject).toEqual({
      kind: 'withdrawal',
      requestId: 'requestA',
    });
    expect(h.session.gate.pending()).toBeNull();

    press(h, '1');
    h.scheduler.advanceBy(GUARD_MS * 10);
    press(h, '1');
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
    expect(h.port.texts(before)).toEqual([]);
  });
});

/** Time steps of many sizes, around the guard, the quiet window and the draft lifetime. */
const TIME_STEPS_MS = [
  0, 1, 2, 50, 150, 299, 300, 301, 700, 1000, 1499, 1500, 1501, 3000, 9000, 20_000, 44_999, 45_000,
];
const PHRASES = [
  'yes',
  'yes, send it',
  'send',
  'one',
  'press one',
  'approve',
  'withdraw',
  'cancel',
  'what is the total',
  'new request',
];
const SEEDS = [1, 7, 2026, 48_611];
const STEPS_PER_SEED = 1500;

function pick<Item>(random: RandomSource, items: readonly Item[]): Item {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('Nothing to pick from.');
  return item;
}

const EVIDENCE_MESSAGES: readonly RelayCallMessage[] = [
  { type: 'info', fields: { name: 'speakerChanged', value: 'off' } },
  { type: 'info', fields: { name: 'tokensPlayed', value: 'all' } },
  { type: 'error' },
  { type: 'observed', shape: { reportedType: 'speakerEvent', fieldNames: ['name', 'type'] } },
];

/** One random input. Returns a short description for the failure message. */
function step(h: FailClosed, random: RandomSource, line: { version: number | null }): string {
  const choice = random.nextInt(12);
  if (choice <= 3) {
    const digit: DtmfKey = random.nextInt(3) === 0 ? '1' : pick(random, DTMF_KEYS);
    h.session.onMessage({ type: 'dtmf', digit });
    return `key ${digit}`;
  }
  if (choice <= 5) {
    const final = choice === 5;
    h.session.onMessage(promptMessage(pick(random, PHRASES), final));
    return final ? 'final prompt' : 'partial prompt';
  }
  if (choice === 6) {
    h.session.onMessage(INTERRUPT_MESSAGE);
    return 'interrupt';
  }
  if (choice === 7) {
    const message = pick(random, EVIDENCE_MESSAGES);
    h.session.onMessage(message);
    return message.type;
  }
  if (choice <= 10) {
    const ms = pick(random, TIME_STEPS_MS);
    h.scheduler.advanceBy(ms);
    return `advance ${String(ms)} ms`;
  }
  line.version = random.nextInt(4) === 0 ? null : 4 + random.nextInt(2);
  return 'target change';
}

describe('[T06] consent gate with the fail-closed tracker: no sequence of inputs sends anything', () => {
  for (const seed of SEEDS) {
    it(`[T06] a seeded walk of ${String(STEPS_PER_SEED)} inputs never consents and never arms (seed ${String(seed)})`, () => {
      const h = failClosedHarness();
      const random = createSeededRandom(seed);
      const line: { version: number | null } = target();
      let opened = 0;

      const begin = (session: FlowSessionLike): void => {
        opened += 1;
        const readback = `Walk readback ${String(opened)}. Press 1.`;
        session.gate.begin(
          opened % 3 === 0
            ? withdrawalRequest(h.scheduler, {
                readback,
                requestId: `walkRequest${String(opened)}`,
              })
            : draftRequest(h.scheduler, {
                readback,
                draftId: `walkDraft${String(opened)}`,
                target: line,
              }),
        );
      };
      h.flow.onStarted = begin;
      // The flow opens a new confirmation on # and on a spoken new request, and pauses on *.
      h.flow.onKey = (key, session) => {
        if (key === '#') begin(session);
        if (key === '*') session.setPaused(!session.paused());
      };
      h.flow.onSpeech = (text, session) => {
        if (text === 'new request') begin(session);
      };
      h.session.start();
      settle(h);

      for (let index = 0; index < STEPS_PER_SEED; index += 1) {
        let action = 'none';
        try {
          action = step(h, random, line);
          settle(h);
        } catch (error) {
          throw new Error(
            `seed ${String(seed)}, step ${String(index)} (${action}): the session threw`,
            { cause: error },
          );
        }
        const state = h.session.gate.pending()?.state ?? 'none';
        if (h.flow.consents.length > 0 || state === 'armed') {
          expect(
            { consents: h.flow.consents.length, state },
            `seed ${String(seed)}, step ${String(index)} (${action})`,
          ).toEqual({ consents: 0, state: 'not armed' });
        }
      }

      expect(h.flow.consents, `seed ${String(seed)}`).toEqual([]);
      // The walk reached the re-prompt path and opened more than one confirmation.
      expect(opened, `seed ${String(seed)}`).toBeGreaterThan(1);
      expect(h.port.count(UNCERTAIN_LINE), `seed ${String(seed)}`).toBeGreaterThan(0);
    });
  }
});
