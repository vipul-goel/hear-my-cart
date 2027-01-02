import { afterEach, describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { OpenQuestion } from '../../../services/facade.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
} from '../../session/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  inbound,
  piece,
  playedOut,
  sentencesOf,
  type Wire,
} from '../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { SPEAKING_AT_MOST_MS } from '../../session/types.js';
import type { Resolution } from '../types.js';
import { OFFER_LAPSE_MS } from './conversation.js';
import {
  TEA,
  hearToTheEnd,
  lineOf,
  pendingOf,
  pressKey,
  repromptLine,
  saidWithin,
  sayWords,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  GUARD_MS,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';

/*
 * How an offer that the call made by itself comes to its end when nobody answers it
 * (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F02 and F05). Nobody asked for it, so it must not stand
 * in the way: it ends ten seconds after the caller's last sign, a report that the caller speaks holds
 * it for a limited time only, and only a reading that the caller brought about starts its times
 * again. However it ends without a yes or a no, the caller hears one line, and no word of a request
 * or a change to ask for again.
 *
 * Each call is on the sample basket with the fake facades, a real call session and a real consent
 * gate. The resolver answers as the test says.
 */

const NO_DATA = "I don't have that information.";
const TO_SEND = 'Please say yes to send it, or no to cancel it.';
const OFFER = `${NO_DATA} Ask the cashier a question about an item? ${TO_SEND}`;
const OFFER_ABOUT_TEA = `${NO_DATA} Ask the cashier about the tea? ${TO_SEND}`;
const LAPSED = 'All right, nothing was sent.';
/** What belongs to a request or a change that the caller asked for, and to no offer. */
const OF_A_REQUEST = /timed out|ask for (?:it|the change) again|changed on the bill|readback/iu;

const ask = (about: OpenQuestion['ask'], items: OpenQuestion['items'] = []): OpenQuestion => ({
  ask: about,
  of: items.length > 0 ? 'named' : 'all',
  items,
  number: 0,
});
const NOT_IN_THE_DATA: Resolution = { kind: 'questions', questions: [ask('noData')], more: false };

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** Every call a test made: none may log a failed step. */
const calls: ConversationHarness[] = [];
afterEach(() => {
  for (const { capture } of calls.splice(0)) {
    const faults = capture
      .records()
      .filter(({ event }) =>
        ['spokenFactsFailed', 'conversationFailed', 'draftDialogFailed'].includes(String(event)),
      );
    expect(faults, 'what the log says of a failed step').toEqual([]);
  }
});

async function call(options: ConversationHarnessOptions = {}): Promise<Call> {
  const resolver = wordsResolver();
  const h = await staffedCall({ ...options, parts: (real) => ({ ...real, resolver }) });
  calls.push(h);
  return { h, resolver };
}

/** A call on which everything said so far is over, so that the message is said at once. */
async function quietCall(): Promise<Call> {
  const c = await call();
  await saidWithin(c.h, 60_000);
  c.h.tracker.finish();
  return c;
}

/** The caller says something that the resolver takes as this. */
function says({ h, resolver }: Call, resolution: Resolution): Promise<string[]> {
  resolver.next = resolution;
  return sayWords(h, 'Some words of the caller.');
}

/** The offer is made and its message is heard to the end: the ten seconds run from here. */
async function offered(c: Call, words = OFFER, resolution = NOT_IN_THE_DATA): Promise<void> {
  expect(await says(c, resolution)).toEqual([words]);
  expect(pendingOf(c.h).subject.kind).toBe('draft');
  await hearToTheEnd(c.h);
}

/** Nothing waits for a yes, nothing was sent, and a 1 and a yes from now on send nothing. */
async function overAndUnsent(h: ConversationHarness): Promise<void> {
  expect(h.callSession.gate.pending()).toBeNull();
  expect(h.fakes.draft.current()).toBeNull();
  h.press('1');
  await h.settle();
  h.speak('Yes.');
  await h.settle();
  expect(h.fakes.requests.sent()).toEqual([]);
  expect(h.trace.filter((step) => step.startsWith('facade request.submit'))).toEqual([]);
}

const lapses = (h: ConversationHarness): string[] => h.said().filter((line) => line === LAPSED);

describe('[T06] an offer of the call and a caller who is heard without words', () => {
  it('[T06] the caller is reported as speaking and never as done: the report holds the offer for its own time after the last sign, and ten seconds later the offer ends', async () => {
    const c = await call();
    await offered(c);
    await saidWithin(c.h, 2_000);
    c.h.callSession.onMessage(inbound(CALLER_ON));
    // While the report counts, and for ten seconds after it has lost its force, nothing lapses.
    const meanwhile = await saidWithin(c.h, SPEAKING_AT_MOST_MS + OFFER_LAPSE_MS - 100);
    expect(meanwhile).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');

    expect(await saidWithin(c.h, 100)).toContain(LAPSED);
    expect(await saidWithin(c.h, 60_000)).not.toContain(LAPSED);
    expect(lapses(c.h)).toHaveLength(1);
    expect(c.h.said().filter((line) => OF_A_REQUEST.test(line))).toEqual([]);
    await overAndUnsent(c.h);
  });

  it('[T06] a sound with no words after the message: the offer ends ten seconds after the last sign, also when the question is read again meanwhile and that reading is reported as played', async () => {
    const c = await call();
    await offered(c);
    await saidWithin(c.h, 1_000);
    c.h.callSession.onMessage(inbound(CALLER_ON));
    await saidWithin(c.h, 800);
    c.h.callSession.onMessage(inbound(CALLER_OFF));

    // The call reads the question again by itself, and that reading is played to its end.
    await saidWithin(c.h, 5_000);
    const played = c.h.flow.lineSent?.(OFFER);
    await saidWithin(c.h, 3_000);
    played?.();
    expect(await saidWithin(c.h, OFFER_LAPSE_MS - 8_000 - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');

    expect(await saidWithin(c.h, 100)).toContain(LAPSED);
    expect(await saidWithin(c.h, 60_000)).not.toContain(LAPSED);
    expect(lapses(c.h)).toHaveLength(1);
    await overAndUnsent(c.h);
  });

  it('[T06] a sound on a call that is never told the end of a message: ten seconds after the sign, and not ten seconds after the time the message may take', async () => {
    const allowed = estimatedSpeakingMs(OFFER);
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, 4_000);
    c.h.callSession.onMessage(inbound(CALLER_ON));
    await saidWithin(c.h, 800);
    c.h.callSession.onMessage(inbound(CALLER_OFF));
    // The sign came inside the time that the message may take; ten seconds after it that time is over.
    expect(4_800 + OFFER_LAPSE_MS).toBeGreaterThan(allowed);
    expect(await saidWithin(c.h, OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
    expect(await saidWithin(c.h, 100)).toContain(LAPSED);
    expect(lapses(c.h)).toHaveLength(1);
    await overAndUnsent(c.h);
  });

  it('[T06] a sound right as the message begins, on such a call: the offer is not given up before the time the message may take is over', async () => {
    const allowed = estimatedSpeakingMs(OFFER);
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, 200);
    c.h.callSession.onMessage(inbound(CALLER_ON));
    c.h.callSession.onMessage(inbound(CALLER_OFF));
    expect(200 + OFFER_LAPSE_MS).toBeLessThan(allowed);
    expect(await saidWithin(c.h, allowed - 200 - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(await saidWithin(c.h, 100)).toContain(LAPSED);
    await overAndUnsent(c.h);
  });

  it('[T06] a reading that was cut off before its end: the next reading is the one that the times are counted for', async () => {
    const allowed = estimatedSpeakingMs(OFFER);
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, allowed + 2_000);
    // The question is read again, that reading is cut off, and it is read once more.
    const again = c.h.flow.lineSent?.(OFFER);
    c.h.flow.linesCut?.({ by: 'voice', lines: again === undefined ? [] : [again] }, c.h.view());
    c.h.flow.lineSent?.(OFFER);
    expect(await saidWithin(c.h, allowed + OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(await saidWithin(c.h, 100)).toContain(LAPSED);
    await overAndUnsent(c.h);
  });
});

describe('[T06] an offer of the call and the keys', () => {
  it.each(['0', '3', '4', '5', '6', '8', '9', '#'] as const)(
    '[T06] the key %s after the message, which the gate takes and does nothing for, does not start the ten seconds again',
    async (key) => {
      const c = await call();
      await offered(c);
      await saidWithin(c.h, 5_000);
      await pressKey(c.h, key);
      expect(pendingOf(c.h).subject.kind).toBe('draft');
      const left = OFFER_LAPSE_MS - GUARD_MS - 5_000;
      expect(await saidWithin(c.h, left - 100)).not.toContain(LAPSED);
      expect(await saidWithin(c.h, 100)).toContain(LAPSED);
      expect(lapses(c.h)).toHaveLength(1);
      await overAndUnsent(c.h);
    },
  );

  it('[T06] the key 7 has it read again, and the ten seconds start again once that reading was played', async () => {
    const c = await call();
    await offered(c);
    await saidWithin(c.h, 5_000);
    c.h.fresh();
    expect(await pressKey(c.h, '7')).toEqual([OFFER]);
    expect(await saidWithin(c.h, OFFER_LAPSE_MS)).not.toContain(LAPSED);
    await c.h.armReadback();
    c.h.fresh();
    expect(await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS - 100)).not.toContain(LAPSED);
    expect(await saidWithin(c.h, 100)).toContain(LAPSED);
    await overAndUnsent(c.h);
  });

  it('[T06] asked for again with 7 until the time of a question is up: it ends with its own line, and no word of a request that timed out', async () => {
    const c = await call();
    await offered(c);
    for (let time = 0; time < 12 && c.h.callSession.gate.pending() !== null; time += 1) {
      await saidWithin(c.h, 4_000);
      if (c.h.callSession.gate.pending() === null) break;
      c.h.press('7');
      await c.h.settle();
      if (c.h.callSession.gate.pending()?.utteranceId != null) await c.h.armReadback();
    }
    await saidWithin(c.h, 15_000);
    expect(lapses(c.h)).toHaveLength(1);
    expect(c.h.said().filter((line) => OF_A_REQUEST.test(line))).toEqual([]);
    await overAndUnsent(c.h);
  });
});

describe('[T06] an offer of the call and a key while its message plays', () => {
  /** What the call says for a key when it cannot tell whether the message finished. */
  const UNCERTAIN = repromptLine();
  const TOTAL_KEY = '3';

  interface Phone extends Call {
    /** The platform sends these messages, all at once. */
    readonly sends: (...wires: readonly Wire[]) => void;
  }

  const onPhone = (c: Call): Phone => ({
    ...c,
    sends: (...wires) => {
      for (const wire of wires) c.h.callSession.onMessage(inbound(wire));
    },
  });

  /**
   * A call whose platform reports what it plays. The total has just been asked for with its key, and
   * everything said up to it was played to its end: no time has passed since those lines were sent,
   * so by the time that their words may take they would go on for long.
   */
  async function reportingCall(): Promise<Phone> {
    let now = (): number => 0;
    const c = onPhone(
      await call({
        track: () =>
          createEventPlaybackTracker({
            clock: { now: () => now() },
            logger: createLogger({ destination: createLineCapture().destination }),
          }),
      }),
    );
    now = () => c.h.scheduler.now();
    c.sends(...playedOut(...c.h.said()));
    await c.h.settle();
    const total = await pressKey(c.h, TOTAL_KEY);
    expect(total).not.toEqual([]);
    c.sends(...playedOut(...total));
    await c.h.settle();
    expect(c.h.fresh()).toEqual([]);
    return c;
  }

  const lapsedInSilence = (h: ConversationHarness): number =>
    h.capture.records().filter(({ event }) => event === 'offerLapsed').length;

  /** Keys that do not count while the message plays: a 1 that came too early, and keys with no part. */
  const KEYS = ['0', '1', '3', '5'] as const;

  it.each(KEYS)(
    '[T06] the key %s while the message plays on, on a call that is told the end of its lines: what was heard before is not counted in front of the question again, and the offer ends ten seconds after the time that the message, the line for the key and the question asked again may take',
    async (key) => {
      const c = await reportingCall();
      expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
      const [first = '', ...rest] = sentencesOf(OFFER);
      c.sends(SPEECH_ON, piece(first));
      await saidWithin(c.h, 300);
      // The call cannot tell whether the message finished: it says so and asks again at once.
      expect(await pressKey(c.h, key)).toEqual([UNCERTAIN, OFFER]);
      // All of it is played in the stretch that the key came in, which tells the call nothing.
      c.sends(
        ...[...rest, ...sentencesOf(UNCERTAIN), ...sentencesOf(OFFER)].map(piece),
        SPEECH_OFF,
      );
      const left = 2 * estimatedSpeakingMs(OFFER) + estimatedSpeakingMs(UNCERTAIN) - 300;
      // Before the time of the question itself is up.
      expect(c.h.scheduler.now() + left + OFFER_LAPSE_MS).toBeLessThan(pendingOf(c.h).expiresAt);

      const meanwhile = await saidWithin(c.h, left + OFFER_LAPSE_MS - 100);
      expect(meanwhile).not.toContain(LAPSED);
      // The call reads the question once more by itself meanwhile, which starts nothing again.
      expect(meanwhile.filter((line) => line === OFFER)).toHaveLength(1);
      expect(pendingOf(c.h).subject.kind).toBe('draft');
      expect(await saidWithin(c.h, 100)).toContain(LAPSED);
      expect(lapsedInSilence(c.h)).toBe(1);
      expect(await saidWithin(c.h, 60_000)).not.toContain(LAPSED);
      expect(c.h.said().filter((line) => OF_A_REQUEST.test(line))).toEqual([]);
      await overAndUnsent(c.h);
    },
  );

  it.each(KEYS)(
    '[T06] the key %s while the message plays on, on a call that is never told the end of a line: nothing says that the message was cut off, so the offer ends ten seconds after the time that the message, the line for the key and the question asked again may take',
    async (key) => {
      const c = onPhone(await call({ track: () => createFailClosedPlaybackTracker() }));
      await saidWithin(c.h, 60_000);
      expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
      c.sends(SPEECH_ON);
      await saidWithin(c.h, 300);
      expect(await pressKey(c.h, key)).toEqual([UNCERTAIN, OFFER]);
      const left = 2 * estimatedSpeakingMs(OFFER) + estimatedSpeakingMs(UNCERTAIN) - 300;
      // Before the time of the question itself is up.
      expect(c.h.scheduler.now() + left + OFFER_LAPSE_MS).toBeLessThan(pendingOf(c.h).expiresAt);

      const meanwhile = await saidWithin(c.h, left + OFFER_LAPSE_MS - 100);
      expect(meanwhile).not.toContain(LAPSED);
      // The call reads the question once more by itself meanwhile, which starts nothing again.
      expect(meanwhile.filter((line) => line === OFFER)).toHaveLength(1);
      expect(pendingOf(c.h).subject.kind).toBe('draft');
      expect(await saidWithin(c.h, 100)).toContain(LAPSED);
      expect(lapsedInSilence(c.h)).toBe(1);
      expect(await saidWithin(c.h, 60_000)).not.toContain(LAPSED);
      await overAndUnsent(c.h);
    },
  );

  it.each(KEYS)(
    '[T06] the key %s cuts the message off, on a call that is never told the end of a line: what it cut off is reported once the question has been sent again, and the offer ends ten seconds after the time that the line for the key and that question may take, counted from the report',
    async (key) => {
      const c = onPhone(await call({ track: () => createFailClosedPlaybackTracker() }));
      await saidWithin(c.h, 60_000);
      expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
      c.sends(SPEECH_ON);
      await saidWithin(c.h, 300);
      expect(await pressKey(c.h, key)).toEqual([UNCERTAIN, OFFER]);
      // The platform's word for what the key cut off comes a moment after the key.
      await saidWithin(c.h, 10);
      c.sends(...cutOff());
      await c.h.settle();
      const left = estimatedSpeakingMs(UNCERTAIN) + estimatedSpeakingMs(OFFER);

      const meanwhile = await saidWithin(c.h, left + OFFER_LAPSE_MS - 100);
      expect(meanwhile).not.toContain(LAPSED);
      // The call reads the question once more by itself meanwhile, which starts nothing again.
      expect(meanwhile.filter((line) => line === OFFER)).toHaveLength(1);
      expect(pendingOf(c.h).subject.kind).toBe('draft');
      expect(await saidWithin(c.h, 100)).toContain(LAPSED);
      expect(lapsedInSilence(c.h)).toBe(1);
      expect(await saidWithin(c.h, 60_000)).not.toContain(LAPSED);
      expect(c.h.said().filter((line) => OF_A_REQUEST.test(line))).toEqual([]);
      await overAndUnsent(c.h);
    },
  );

  it('[T06] a key that cuts the message off, on a call that is told the end of its lines: the ten seconds run from the reported end of the question asked again', async () => {
    const c = await reportingCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    const [first = ''] = sentencesOf(OFFER);
    c.sends(SPEECH_ON, piece(first));
    await saidWithin(c.h, 300);
    expect(await pressKey(c.h, '3')).toEqual([UNCERTAIN, OFFER]);
    await saidWithin(c.h, 10);
    c.sends(...cutOff());
    await c.h.settle();
    // The line for the key and the question are played, and the platform reports their end.
    await saidWithin(c.h, 7_000);
    c.sends(...playedOut(UNCERTAIN, OFFER));
    await c.h.settle();
    expect(c.h.fresh()).toEqual([]);

    const meanwhile = await saidWithin(c.h, OFFER_LAPSE_MS - 100);
    expect(meanwhile).not.toContain(LAPSED);
    expect(meanwhile).not.toContain(OFFER);
    expect(await saidWithin(c.h, 100)).toContain(LAPSED);
    expect(lapsedInSilence(c.h)).toBe(1);
    await overAndUnsent(c.h);
  });

  it.each([
    ['sooner than its words were estimated to take', 0.5],
    ['later than its words were estimated to take', 1.5],
  ] as const)(
    '[T06] the line before the message is reported as played %s, and the message never: the message is allowed its time from that report, and ten seconds later the offer ends',
    async (_when, share) => {
      const c = await quietCall();
      const [total = '', ...more] = await pressKey(c.h, TOTAL_KEY);
      expect(more).toEqual([]);
      expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
      const line = c.h.tracker.sent().find(({ text }) => text === total);
      if (line === undefined) throw new Error('the line before the message was not sent');
      // While the time first allowed for the message still runs.
      expect((share - 1) * estimatedSpeakingMs(total)).toBeLessThan(estimatedSpeakingMs(OFFER));
      await saidWithin(c.h, Math.round(share * estimatedSpeakingMs(total)));
      c.h.tracker.finish(line.id);
      await c.h.settle();
      const left = estimatedSpeakingMs(OFFER);

      expect(await saidWithin(c.h, left + OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
      expect(pendingOf(c.h).subject.kind).toBe('draft');
      expect(await saidWithin(c.h, 100)).toContain(LAPSED);
      expect(lapsedInSilence(c.h)).toBe(1);
      await overAndUnsent(c.h);
    },
  );
});

describe('[T06] an offer of the call whose item changes on the bill', () => {
  const scannedAgain = (h: ConversationHarness): void => {
    h.fakes.register.scan(TEA);
  };
  const takenOff = (h: ConversationHarness): void => {
    h.fakes.register.setQuantity(TEA, 0);
  };

  it.each([
    ['is scanned once more', scannedAgain],
    ['is taken off the bill', takenOff],
  ] as const)(
    '[T06] the item %s: the offer ends with its own line, and nothing is said of a change to ask for again',
    async (_what, change) => {
      const c = await call();
      const tea = lineOf(c.h, TEA);
      const about: Resolution = {
        kind: 'questions',
        questions: [ask('noData', [{ sku: tea.item.sku, variant: tea.item.variant }])],
        more: false,
      };
      await offered(c, OFFER_ABOUT_TEA, about);
      change(c.h);
      await c.h.settle();
      expect(c.h.fresh()).toEqual([LAPSED]);
      expect(await saidWithin(c.h, 60_000)).not.toContain(LAPSED);
      expect(c.h.said().filter((line) => OF_A_REQUEST.test(line))).toEqual([]);
      await overAndUnsent(c.h);
    },
  );

  it('[T06] a request that the caller asked for keeps its own words when its item changes', async () => {
    const c = await call();
    const tea = lineOf(c.h, TEA);
    const [readback] = await says(c, {
      kind: 'cashier',
      asked: { kind: 'topic', topic: { topic: 'itemQuestion', lineId: tea.lineId } },
    });
    expect(readback).toBe(`Ask the cashier about the tea? ${TO_SEND}`);
    await hearToTheEnd(c.h);
    c.h.fakes.register.scan(TEA);
    await c.h.settle();
    const said = c.h.fresh();
    expect(said).not.toContain(LAPSED);
    expect(said.join(' ')).toMatch(/changed on the bill/u);
  });
});

describe('[T06] an offer of the call that cannot be made', () => {
  it('[T06] on a call that is ending the gate opens no question: the caller hears the answer as it is without an offer, and nothing is left waiting', async () => {
    const c = await call();
    c.h.callSession.end();
    const [answer, ...more] = await says(c, NOT_IN_THE_DATA);
    expect(more).toEqual([]);
    expect(answer).toMatch(/^I don't have that information\. /u);
    expect(answer).not.toMatch(/Ask the cashier|say yes/u);
    expect(c.h.callSession.gate.pending()).toBeNull();
    const later = await saidWithin(c.h, 60_000);
    expect(later).not.toContain(LAPSED);
    expect(later.join(' ')).not.toMatch(/Ask the cashier|say yes/u);
    expect(c.h.fakes.requests.sent()).toEqual([]);
  });
});
