import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { createEventPlaybackTracker } from '../../session/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  piece,
  playedOut,
  prompt,
  sentencesOf,
  type Wire,
} from '../../session/playback/test-support.js';
import {
  draftRemoval,
  hearToTheEnd,
  offerWithdrawal,
  pendingOf,
  pressKey,
  sendRemoval,
  stageOf,
} from './key-lines-support.js';
import { GUARD_MS, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * What a caller hears on a whole call for a clear yes that did not count (docs/FEATURES.md, F05 and
 * section 6.5; docs/TEST_PLAN.md, T06), for a request to send and for an offer to withdraw one: that
 * the yes may have come too early, or only that nothing came of it yet, then the question and how to
 * answer it. The keys follow after two such answers in a row, whichever line was said, and a repeat
 * gives the question without any line before it. Every line is written out.
 */

interface Waits {
  readonly what: string;
  /** Brings a call to it: its reading has been sent. */
  readonly open: (h: ConversationHarness) => Promise<void>;
  readonly item: readonly string[];
  readonly question: string;
  readonly ending: string;
  /** The whole reading, and the same once the keys are due. */
  readonly reading: string;
  readonly withKeys: string;
  readonly tooEarly: string;
  readonly notYet: string;
  readonly uncertain: string;
  readonly cannotTell: string;
  /** How the request stands once a yes was acted on. */
  readonly after: 'QUEUED' | 'WITHDRAWN';
}

const DRAFT: Waits = {
  what: 'a request',
  open: async (h) => {
    await draftRemoval(h);
  },
  item: ['Instant coffee, 200 g packet.', 'The bill shows two packets.'],
  question: 'Ask the cashier to remove this item from the bill?',
  ending: 'Please say yes to send it, or no to cancel it.',
  reading:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
  withKeys:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Say yes or no, or press 1 for yes, 2 for no.',
  tooEarly: 'That may have come too early, so nothing was sent. Let me ask again.',
  notYet: 'Nothing was sent yet. Let me ask again.',
  uncertain:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  cannotTell:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  after: 'QUEUED',
};

const WITHDRAWAL: Waits = {
  what: 'an offer to withdraw',
  open: async (h) => {
    await sendRemoval(h);
    await offerWithdrawal(h);
  },
  item: [],
  question: 'Do you want to withdraw your request for instant coffee?',
  ending: 'Please say yes to withdraw it, or no to keep it.',
  reading:
    'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.',
  withKeys:
    'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.',
  tooEarly:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
  notYet: 'Your request was not withdrawn yet. Let me ask again.',
  uncertain:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
  cannotTell:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
  after: 'WITHDRAWN',
};

const BOTH = [DRAFT, WITHDRAWAL];

/** The caller says this, and the call answers: every line sent for it. */
async function answer(
  h: ConversationHarness,
  words: string,
  afterMs?: number,
  forMs?: number,
): Promise<readonly string[]> {
  expect(h.fresh(), 'lines sent before these words that the test did not read').toEqual([]);
  await h.utter(words, afterMs, forMs);
  await h.settle();
  return h.fresh();
}

async function opened(waits: Waits): Promise<ConversationHarness> {
  const h = await staffedCall();
  await waits.open(h);
  return h;
}

/**
 * A call that tells nothing of the readings from the moment what waits is read: no line is known to
 * be over, nor to play on.
 */
async function openedUntold(waits: Waits): Promise<ConversationHarness> {
  let told = true;
  const h = await staffedCall({
    track: (scripted) => ({
      ...scripted,
      answer: (id) => (told ? scripted.answer(id) : 'unknown'),
    }),
  });
  await waits.open(h);
  told = false;
  return h;
}

/** What the last answer came to at the gate, as it was logged. */
const lastResult = (h: ConversationHarness): unknown =>
  h.capture
    .records()
    .filter(({ event }) => event === 'spokenAnswer')
    .at(-1)?.result;

/** Nothing of what waits was acted on, and it still waits. */
function stillWaits(h: ConversationHarness, { after }: Waits): void {
  expect(h.callSession.gate.pending()).not.toBeNull();
  expect(h.fakes.request.latest()?.status).not.toBe(after);
}

/** The reading is heard to its end, and a yes after it is acted on. */
async function thenAYesCounts(h: ConversationHarness, waits: Waits): Promise<void> {
  await hearToTheEnd(h);
  await answer(h, 'Yes.');
  expect(lastResult(h)).toBe('consented');
  expect(h.fakes.request.latest()?.status).toBe(waits.after);
}

/** The ways of a yes that hears that it may have come too early, each to a reading just sent. */
const TOO_EARLY: readonly {
  readonly how: string;
  readonly result: string;
  readonly yes: (h: ConversationHarness) => Promise<readonly string[]>;
}[] = [
  {
    how: 'begun before the wait after the question was over',
    result: 'began-early',
    yes: async (h) => {
      await hearToTheEnd(h);
      return answer(h, 'Yes.', 0);
    },
  },
  {
    how: 'with no sign of when it was begun',
    result: 'start-unknown',
    yes: async (h) => {
      await hearToTheEnd(h);
      h.speak('Yes.');
      await h.settle();
      return h.fresh();
    },
  },
  {
    how: 'over the message, which plays on',
    result: 'not-armed',
    yes: (h) => answer(h, 'Yes.'),
  },
  {
    how: 'over the message, which it cuts off',
    result: 'not-armed',
    yes: (h) => {
      h.interrupt();
      expect(pendingOf(h).utteranceId, 'no reading plays').toBeNull();
      return answer(h, 'Yes.', 100);
    },
  },
  {
    how: 'in the wait right after the message',
    result: 'not-armed',
    yes: (h) => {
      const { utteranceId } = pendingOf(h);
      if (utteranceId === null) throw new Error('expected a reading in flight');
      h.tracker.finish(utteranceId);
      expect(GUARD_MS).toBeGreaterThan(200);
      return answer(h, 'Yes.', 50, 150);
    },
  },
];

const EACH_TOO_EARLY = BOTH.flatMap((waits) =>
  TOO_EARLY.map((row) => ({ what: waits.what, waits, ...row })),
);

describe('[T06] a yes that may have come too early: the caller hears why it did not count, and the question again', () => {
  it.each(EACH_TOO_EARLY)(
    '[T06][F05] $what, a yes $how: nothing is done, and a yes to the new reading counts',
    async ({ waits, result, yes }) => {
      const h = await opened(waits);
      expect(await yes(h)).toEqual([waits.tooEarly, waits.reading]);
      expect(lastResult(h)).toBe(result);
      stillWaits(h, waits);
      await thenAYesCounts(h, waits);
    },
  );

  it.each(EACH_TOO_EARLY)(
    '[T06][F05] $what, a yes $how, twice in a row: the second time the question comes with its keys',
    async ({ waits, yes }) => {
      const h = await opened(waits);
      expect(await yes(h)).toEqual([waits.tooEarly, waits.reading]);
      expect(await yes(h)).toEqual([waits.tooEarly, waits.withKeys]);
      stillWaits(h, waits);
      await thenAYesCounts(h, waits);
    },
  );

  it.each(EACH_TOO_EARLY)(
    '[T06][F05] $what, a yes $how, and then a repeat, in words or by 7: the reading alone',
    async ({ waits, yes }) => {
      for (const repeat of ['Repeat.', '7'] as const) {
        const h = await opened(waits);
        expect(await yes(h)).toEqual([waits.tooEarly, waits.reading]);
        await hearToTheEnd(h);
        const again = repeat === '7' ? await pressKey(h, '7') : await answer(h, repeat);
        expect(again, repeat).toEqual([waits.reading]);
        stillWaits(h, waits);
        await thenAYesCounts(h, waits);
      }
    },
  );
});

describe('[T06] a yes that did not count for another reason: the caller hears that nothing came of it yet', () => {
  const OTHER: readonly {
    readonly how: string;
    readonly result: string;
    readonly yes: (h: ConversationHarness) => Promise<readonly string[]>;
  }[] = [
    {
      how: 'while earlier words are still being worked out',
      result: 'held',
      yes: async (h) => {
        await hearToTheEnd(h);
        h.intents.script('How much is that?', {
          kind: 'intent',
          intent: { kind: 'query', field: 'total' },
          delayMs: 2_500,
        });
        expect(await answer(h, 'How much is that?')).toEqual([]);
        return answer(h, 'Yes.', 500);
      },
    },
    {
      how: 'once something else was said',
      result: 'not-last-said',
      yes: async (h) => {
        await hearToTheEnd(h);
        // The register stops sending the bill, and then sends it again.
        h.fakes.register.setAvailability('stale');
        await h.settle(3_000);
        h.fakes.register.setAvailability(null);
        await h.settle();
        expect(h.fresh()).toEqual([
          'There is a connection problem. I cannot give current bill details right now.',
        ]);
        return answer(h, 'Yes.');
      },
    },
  ];
  const EACH = BOTH.flatMap((waits) => OTHER.map((row) => ({ what: waits.what, waits, ...row })));

  /** What waits is read on a call that says by itself when an item is scanned twice. */
  async function openedWithAlerts(waits: Waits): Promise<ConversationHarness> {
    const h = await staffedCall();
    h.intents.script('Tell me when an item is scanned twice.', {
      kind: 'intent',
      intent: { kind: 'alerts', repeats: true },
    });
    expect(await answer(h, 'Tell me when an item is scanned twice.')).toEqual([
      'Repeat alerts are on. Two packets of instant coffee are on the register.',
    ]);
    await waits.open(h);
    return h;
  }

  it.each(EACH)(
    '[T06][F05] $what, a yes $how: nothing is done, and a yes to the new reading counts',
    async ({ waits, result, yes }) => {
      const h = await openedWithAlerts(waits);
      expect(await yes(h)).toEqual([waits.notYet, waits.reading]);
      expect(lastResult(h)).toBe(result);
      stillWaits(h, waits);
      await thenAYesCounts(h, waits);
    },
  );

  it.each(EACH)(
    '[T06][F05] $what, after a yes that came too early a yes $how is the second in a row, and the keys come, as they do the other way round',
    async ({ waits, yes }) => {
      const earlyFirst = await openedWithAlerts(waits);
      expect(await answer(earlyFirst, 'Yes.')).toEqual([waits.tooEarly, waits.reading]);
      expect(await yes(earlyFirst)).toEqual([waits.notYet, waits.withKeys]);
      const earlyLast = await openedWithAlerts(waits);
      expect(await yes(earlyLast)).toEqual([waits.notYet, waits.reading]);
      expect(await answer(earlyLast, 'Yes.')).toEqual([waits.tooEarly, waits.withKeys]);
      for (const h of [earlyFirst, earlyLast]) stillWaits(h, waits);
    },
  );
});

describe('[T06] a call that cannot tell whether the message was heard', () => {
  it.each(BOTH)(
    '[T06][F05] $what: a yes after the message, or while it may still play, hears that its end could not be confirmed; the third time, that nothing can come of it',
    async (waits) => {
      const h = await openedUntold(waits);
      expect(await answer(h, 'Yes.', 100)).toEqual([waits.uncertain, waits.reading]);
      expect(await answer(h, 'Yes.', 8_000)).toEqual([waits.uncertain, waits.withKeys]);
      expect(await answer(h, 'Yes.')).toEqual([waits.cannotTell]);
      expect(lastResult(h)).toBe('uncertain');
      stillWaits(h, waits);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a yes that cuts the message off hears that it may have come too early, twice, and the third time that nothing can come of it',
    async (waits) => {
      const h = await openedUntold(waits);
      const cutsIn = (): Promise<readonly string[]> => {
        h.interrupt();
        return answer(h, 'Yes.', 100);
      };
      expect(await cutsIn()).toEqual([waits.tooEarly, waits.reading]);
      expect(await cutsIn()).toEqual([waits.tooEarly, waits.withKeys]);
      expect(await cutsIn()).toEqual([waits.cannotTell]);
      expect(lastResult(h)).toBe('not-armed');
      stillWaits(h, waits);
    },
  );
});

describe('[T06] a phone call that reports each sentence as it ends', () => {
  interface Phone {
    readonly h: ConversationHarness;
    /** The platform sends these messages, all at once. */
    readonly sends: (...wires: readonly Wire[]) => void;
    /** The lines said right before the reading, which the platform plays in the same stretch. */
    readonly before: readonly string[];
  }

  /** What waits has just been read out to the platform, and nothing of it was played yet. */
  async function onPhone(waits: Waits): Promise<Phone> {
    let now = (): number => 0;
    const h = await staffedCall({
      track: () =>
        createEventPlaybackTracker({
          clock: { now: () => now() },
          logger: createLogger({ destination: createLineCapture().destination }),
        }),
    });
    now = () => h.scheduler.now();
    const sends = (...wires: readonly Wire[]): void => {
      for (const wire of wires) h.callSession.onMessage(inbound(wire));
    };
    let played = 0;
    const plays = (): void => {
      sends(...playedOut(...h.said().slice(played)));
      played = h.said().length;
    };
    plays();
    await draftRemoval(h);
    if (waits === WITHDRAWAL) {
      plays();
      await h.settle(GUARD_MS);
      expect(stageOf(h)).toBe('armed');
      await pressKey(h, '1');
      plays();
      await offerWithdrawal(h);
    }
    return { h, sends, before: h.said().slice(played, -1) };
  }

  /** The reading is played: the time from the end of its question to the end of all of it. */
  const ENDING_MS = 2_600;
  /** From the beginning of one word to the word, at the most. */
  const ONE_WORD_MS = 3_120;

  /** The words come so long after the end of the question, or of the piece that holds it. */
  async function yesAfter(
    { h, sends, before }: Phone,
    { item, question, ending }: Waits,
    afterMs: number,
    apart: boolean,
  ): Promise<readonly string[]> {
    sends(SPEECH_ON, ...[...before.flatMap(sentencesOf), ...item].map(piece));
    if (apart) sends(piece(question));
    await h.settle(ENDING_MS);
    sends(piece(apart ? ending : `${question} ${ending}`), SPEECH_OFF);
    await h.settle(afterMs - ENDING_MS);
    sends(prompt('Yes.'));
    await h.settle();
    return h.fresh();
  }

  it.each(BOTH)(
    '[T06][F05] $what: a yes counts from the end of the question and the wait after it, though the sentence on how to answer still played then; a moment sooner it may have come too early',
    async (waits) => {
      const sooner = await onPhone(waits);
      expect(await yesAfter(sooner, waits, GUARD_MS + ONE_WORD_MS - 1, true)).toEqual([
        waits.tooEarly,
        waits.reading,
      ]);
      expect(lastResult(sooner.h)).toBe('start-unknown');
      stillWaits(sooner.h, waits);

      const inTime = await onPhone(waits);
      await yesAfter(inTime, waits, GUARD_MS + ONE_WORD_MS, true);
      expect(lastResult(inTime.h)).toBe('consented');
      expect(inTime.h.fakes.request.latest()?.status).toBe(waits.after);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: with the question and that sentence reported as one piece, a yes counts from the end of both',
    async (waits) => {
      const sooner = await onPhone(waits);
      const afterMs = ENDING_MS + GUARD_MS + ONE_WORD_MS;
      expect(await yesAfter(sooner, waits, afterMs - 1, false)).toEqual([
        waits.tooEarly,
        waits.reading,
      ]);
      expect(lastResult(sooner.h)).toBe('start-unknown');

      const inTime = await onPhone(waits);
      await yesAfter(inTime, waits, afterMs, false);
      expect(lastResult(inTime.h)).toBe('consented');
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a yes whose voice cuts off the message hears that it may have come too early; once the new reading was played, a yes counts',
    async (waits) => {
      const { h, sends } = await onPhone(waits);
      await h.settle(300);
      sends(SPEECH_ON, CALLER_ON, SPEECH_OFF, piece(waits.question.slice(0, 6)), INTERRUPT);
      await h.settle(500);
      sends(CALLER_OFF, prompt('Yes.'));
      await h.settle();
      expect(h.fresh()).toEqual([waits.tooEarly, waits.reading]);
      expect(lastResult(h)).toBe('not-armed');
      sends(...playedOut(waits.tooEarly, waits.reading));
      await h.settle(GUARD_MS);
      expect(stageOf(h)).toBe('armed');
      await answer(h, 'Yes.');
      expect(lastResult(h)).toBe('consented');
    },
  );
});
