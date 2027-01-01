import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { lineChange } from '../../../services/requests/test-support.js';
import {
  createEventPlaybackTracker,
  type FlowSession,
  type UtteranceId,
} from '../../session/index.js';
import {
  PLATFORM_ERROR,
  SPEECH_ON,
  cutOff,
  inbound,
  piece,
  playedOut,
  sentencesOf,
  type Wire,
} from '../../session/playback/test-support.js';
import { draftReadback } from '../../templates/readback/index.js';
import type { DraftDialog, ProposedChange, Resolution } from '../types.js';
import type { ConversationParts } from './index.js';
import {
  COFFEE,
  RICE,
  TEA,
  answerArrives,
  hearToTheEnd,
  holdWaitMs,
  lineOf,
  openMenu,
  pendingOf,
  pressKey,
  sayWords,
  stopReplays,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { cashierDeclines, sendHeard, totalNow } from './menu-repeat-support.js';
import { GUARD_MS, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * A new request read back in place of one that waited for its answer (docs/FEATURES.md, section 6.5;
 * docs/TEST_PLAN.md, T06). The call says which request is gone, as a line of its own, and then reads
 * the new one back. That line is said once, and never again: not in a repeat, not for a 7, not with a
 * later reading, and not when it was cut off. It is not said when the new request corrects the one
 * that waited, or when nothing waited any more. It is no part of the reading the consent gate waits
 * on, so nothing said or pressed before the end of that reading sends anything.
 */

const COFFEE_GONE = 'Your request for instant coffee was cancelled. Nothing was sent.';
const TEA_GONE = 'Your request for tea was cancelled. Nothing was sent.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
/** Said by itself as the bill is lost. */
const CONNECTION_PROBLEM =
  'There is a connection problem. I cannot give current bill details right now.';
/** Said in place of a reading while the bill cannot be checked. */
const NOT_READ =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
const NAMES_ONE_GONE = /^Your request for .+ was cancelled\./u;

type Proposal = ProposedChange['proposal'];
const TO_ONE: Proposal = { kind: 'setQuantity', quantity: 1 };
const TO_THREE: Proposal = { kind: 'setQuantity', quantity: 3 };
const REMOVE: Proposal = { kind: 'remove' };

type Sku = Parameters<typeof lineOf>[1];

const PRICE: Proposal = { kind: 'priceReview' };
const DISCOUNT: Proposal = { kind: 'discountReview' };

interface Talk {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

const change = (h: ConversationHarness, sku: Sku, proposal: Proposal): Resolution => ({
  kind: 'change',
  change: { lineId: lineOf(h, sku).lineId, proposal },
});

/** The readback of the draft the call holds now. */
function readbackNow(h: ConversationHarness): string {
  const facts = h.fakes.draft.current();
  if (facts === null) throw new Error('expected a draft');
  return draftReadback(facts);
}

/** The caller asks for this change in speech: every line sent for it. */
function asksFor({ h, resolver }: Talk, sku: Sku, proposal: Proposal): Promise<string[]> {
  resolver.next = change(h, sku, proposal);
  return sayWords(h, 'Please change my bill.');
}

/** A staffed call on which this change waits for its answer, being read. */
async function waiting(
  sku: Sku,
  proposal: Proposal,
  parts: (real: ConversationParts) => ConversationParts = (real) => real,
): Promise<Talk> {
  const resolver = wordsResolver();
  const h = await staffedCall({ parts: (real) => ({ ...parts(real), resolver }) });
  const talk = { h, resolver };
  expect(await asksFor(talk, sku, proposal)).toEqual([readbackNow(h)]);
  return talk;
}

/** The change to the coffee waited, and the removal of the rice was asked for: both lines are sent. */
async function replaced(): Promise<Talk> {
  const talk = await waiting(COFFEE, TO_ONE);
  await hearToTheEnd(talk.h);
  expect(await asksFor(talk, RICE, REMOVE)).toEqual([COFFEE_GONE, readbackNow(talk.h)]);
  return talk;
}

const sends = (h: ConversationHarness): number =>
  h.trace.filter((entry) => entry === 'facade request.submit').length;

const goneLines = (h: ConversationHarness): string[] =>
  h.said().filter((line) => NAMES_ONE_GONE.test(line));

/** One request was sent, and it is the removal of the rice. */
function onlyTheRiceWasSent(h: ConversationHarness): void {
  expect(sends(h)).toBe(1);
  const sent = h.fakes.requests.sent().map(lineChange);
  expect(sent.map(({ kind, lineId }) => ({ kind, lineId }))).toEqual([
    { kind: 'remove', lineId: lineOf(h, RICE).lineId },
  ]);
}

interface Pair {
  readonly what: string;
  readonly from: readonly [Sku, Proposal];
  readonly to: readonly [Sku, Proposal];
}

describe('[T06][F05] which new requests name the one that is gone', () => {
  it.each<Pair>([
    { what: 'another item', from: [COFFEE, TO_ONE], to: [TEA, REMOVE] },
    { what: 'the same change of another item', from: [COFFEE, REMOVE], to: [RICE, REMOVE] },
    { what: 'a review in place of a quantity', from: [COFFEE, TO_ONE], to: [COFFEE, PRICE] },
    { what: 'a removal in place of a review', from: [COFFEE, DISCOUNT], to: [COFFEE, REMOVE] },
    { what: 'the other review', from: [COFFEE, PRICE], to: [COFFEE, DISCOUNT] },
  ])('[T06][F05] $what: the line, then the new readback', async ({ from, to }) => {
    const talk = await waiting(...from);
    await hearToTheEnd(talk.h);
    expect(await asksFor(talk, ...to)).toEqual([COFFEE_GONE, readbackNow(talk.h)]);
    expect(sends(talk.h)).toBe(0);
  });

  it.each([
    { what: 'another quantity', from: TO_ONE, to: TO_THREE },
    { what: 'the removal in place of a quantity', from: TO_ONE, to: REMOVE },
    { what: 'a quantity in place of the removal', from: REMOVE, to: TO_ONE },
    { what: 'the same quantity again', from: TO_ONE, to: TO_ONE },
    { what: 'the same price review again', from: PRICE, to: PRICE },
    { what: 'the same discount review again', from: DISCOUNT, to: DISCOUNT },
  ])('[T06][F05] $what, of the same item: the new readback alone', async ({ from, to }) => {
    const talk = await waiting(COFFEE, from);
    await hearToTheEnd(talk.h);
    expect(await asksFor(talk, COFFEE, to)).toEqual([readbackNow(talk.h)]);
    expect(goneLines(talk.h)).toEqual([]);
    expect(sends(talk.h)).toBe(0);
  });

  it('[T06][F05] a third request names the second, and not the first again', async () => {
    const talk = await waiting(COFFEE, REMOVE);
    const { h } = talk;
    await hearToTheEnd(h);
    expect(await asksFor(talk, TEA, REMOVE)).toEqual([COFFEE_GONE, readbackNow(h)]);
    await hearToTheEnd(h);
    expect(await asksFor(talk, COFFEE, REMOVE)).toEqual([TEA_GONE, readbackNow(h)]);
  });
});

describe('[T06][F05] the line for a replaced request is said once', () => {
  it.each([
    ['a 7', async (talk: Talk) => pressKey(talk.h, '7'), []],
    [
      'a spoken repeat',
      async (talk: Talk) => {
        talk.resolver.next = { kind: 'repeat' };
        return sayWords(talk.h, 'Could I hear the last part a second time?');
      },
      [],
    ],
    [
      'a question about the bill',
      async (talk: Talk) => {
        talk.resolver.next = { kind: 'query', question: { field: 'total' } };
        return sayWords(talk.h, 'What does it come to?');
      },
      ['total'],
    ],
  ] as const)(
    '[T06][F05] after %s only the new request is read again, once more and once more',
    async (_what, act, before) => {
      const talk = await replaced();
      const { h } = talk;
      for (let again = 0; again < 2; again += 1) {
        await hearToTheEnd(h);
        expect(await act(talk)).toEqual([...before.map(() => totalNow(h)), readbackNow(h)]);
      }
      await h.settle(60_000);
      expect(goneLines(h)).toEqual([COFFEE_GONE]);
    },
  );

  it('[T06][F05] cut off by the caller, the new request is read again and the line is not', async () => {
    const { h } = await replaced();
    h.interrupt();
    await h.settle(holdWaitMs(h));
    expect(h.fresh()).toEqual([readbackNow(h)]);
    expect(goneLines(h)).toEqual([COFFEE_GONE]);
  });

  it('[T06][F05] after a platform error the new request is read again and the line is not', async () => {
    const { h } = await replaced();
    h.callSession.onMessage(inbound(PLATFORM_ERROR));
    await h.settle(5_000);
    expect(h.fresh()).toEqual([readbackNow(h)]);
    expect(goneLines(h)).toEqual([COFFEE_GONE]);
  });

  it('[T06][F05] once the new request was cancelled, 7 says that, and never the line', async () => {
    const { h } = await replaced();
    expect(await pressKey(h, '2')).toEqual([CANCELLED]);
    expect(await pressKey(h, '7')).toEqual([CANCELLED]);
    expect(goneLines(h)).toEqual([COFFEE_GONE]);
  });
});

describe('[T06][F05] the bill cannot be checked as the new request is to be read', () => {
  /** The rice was asked for in place of the coffee, and the bill was lost before a line was sent. */
  async function replacedUnread(): Promise<Talk> {
    const talk = await waiting(COFFEE, TO_ONE);
    const { h, resolver } = talk;
    await hearToTheEnd(h);
    resolver.next = change(h, RICE, REMOVE);
    h.speak('Please change my bill.');
    await answerArrives();
    h.fakes.register.setAvailability('stale');
    await h.settle(1_000);
    expect(h.fresh()).toEqual([CONNECTION_PROBLEM, COFFEE_GONE, NOT_READ]);
    return talk;
  }

  it('[T06][F05][T13] the line about the replaced request is said all the same, and then the words in place of the reading, with nothing of the new request', async () => {
    const { h } = await replacedUnread();
    expect(h.said().join(' ')).not.toContain('Rice');
    expect(pendingOf(h).subject.kind, 'the new request waits').toBe('draft');
    expect(sends(h)).toBe(0);
  });

  it.each([
    [
      'a spoken repeat',
      (h: ConversationHarness) => sayWords(h, 'Repeat.'),
      'Rice, 5 kg bag. The bill shows one bag. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
    ],
    [
      'a 7',
      (h: ConversationHarness) => pressKey(h, '7'),
      'Rice, 5 kg bag. The bill shows one bag. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
    ],
  ])(
    '[T06][F05][T13] with the bill back, %s gets the new reading alone, and a yes after it sends the new request',
    async (_what, again, reading) => {
      const { h } = await replacedUnread();
      h.fakes.register.setAvailability(null);
      await h.settle(1_000);
      h.fresh();
      expect(await again(h)).toEqual([reading]);
      expect(goneLines(h)).toEqual([COFFEE_GONE]);
      await hearToTheEnd(h);
      await h.utter('Yes.');
      await h.settle();
      onlyTheRiceWasSent(h);
    },
  );
});

describe('[T06][F05] when nothing is said of the request that waited', () => {
  it('[T06][F05] a new request that is refused: the first one still waits, and a yes sends it', async () => {
    const talk = await waiting(COFFEE, TO_ONE);
    const { h } = talk;
    const before = pendingOf(h);
    const question = readbackNow(h);
    await hearToTheEnd(h);
    const said = await asksFor(talk, RICE, TO_ONE);
    expect(said).toHaveLength(2);
    expect(said[1]).toBe(question);
    expect(pendingOf(h).id).toBe(before.id);
    await hearToTheEnd(h);
    await h.utter('Yes.');
    await h.settle();
    const sentFor = h.fakes.requests.sent().map((sent) => lineChange(sent).lineId);
    expect(sentFor).toEqual([lineOf(h, COFFEE).lineId]);
    expect(goneLines(h)).toEqual([]);
  });

  it('[T06][F05] a new readback that could not be opened', async () => {
    let broken = false;
    /** The session as it is, but for a gate that opens nothing once it is broken. */
    const seen = (session: FlowSession): FlowSession => {
      const begin: FlowSession['gate']['begin'] = (request) => {
        if (broken) throw new Error('The gate could not open it.');
        return session.gate.begin(request);
      };
      return { ...session, gate: { ...session.gate, begin } };
    };
    const talk = await waiting(COFFEE, TO_ONE, (real) => {
      const propose: DraftDialog['propose'] = (proposed, session) =>
        real.draft.propose(proposed, seen(session));
      return { ...real, draft: { ...real.draft, propose } };
    });
    await hearToTheEnd(talk.h);
    broken = true;
    expect(await asksFor(talk, RICE, REMOVE)).toEqual([
      'I could not read that request back. Nothing was sent.',
    ]);
    await talk.h.settle(60_000);
    expect(goneLines(talk.h)).toEqual([]);
    expect(talk.h.callSession.gate.pending()).toBeNull();
    expect(sends(talk.h)).toBe(0);
  });

  it.each<readonly [string, (talk: Talk) => Promise<void>]>([
    [
      'a no',
      async ({ h }: Talk) => {
        await h.utter('No.');
        await h.settle();
      },
    ],
    ['a 2', async ({ h }: Talk) => void (await pressKey(h, '2'))],
    [
      'a pause',
      async ({ h }: Talk) => {
        await pressKey(h, '*');
        await pressKey(h, '*');
      },
    ],
    ['the end of its time', async ({ h }: Talk) => h.settle(60_000)],
    [
      'a yes that sent it, and the cashier’s no to it',
      async ({ h }: Talk) => {
        await sendHeard(h);
        await cashierDeclines(h);
      },
    ],
  ])(
    '[T06][F05] the first one had ended before by %s: the new readback alone',
    async (_what, end) => {
      const talk = await waiting(COFFEE, TO_ONE);
      await end(talk);
      talk.h.fresh();
      expect(talk.h.callSession.gate.pending()).toBeNull();
      expect(await asksFor(talk, RICE, REMOVE)).toEqual([readbackNow(talk.h)]);
      expect(goneLines(talk.h)).toEqual([]);
    },
  );

  it('[T06][F05][F04] the keypad menu ends the first one itself and says so: a request from the menu after that is read back alone', async () => {
    const talk = await waiting(COFFEE, TO_ONE);
    const { h } = talk;
    const question = readbackNow(h);
    await stopReplays(h, () => question);
    expect((await pressKey(h, '#'))[0]).toBe(CANCELLED);
    expect(await pressKey(h, '0')).toHaveLength(1);
    await openMenu(h);
    await pressKey(h, '1');
    expect(await pressKey(h, '2')).toEqual([readbackNow(h)]);
    expect(goneLines(h)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Consent
 * ------------------------------------------------------------------------------------------ */

/** A call with both lines sent, and how its tracker comes to know what was played. */
interface Playing extends Talk {
  /** The platform plays so much: the line alone, the line and a part of the reading, or both. */
  readonly play: (upTo: 'the line' | 'a part of the reading' | 'the end') => void;
  /** Everything said since is played to its end, and the guard window passes. */
  readonly heard: () => Promise<void>;
}

const sentAs = (h: ConversationHarness, text: string): UtteranceId => {
  const id = h.tracker
    .sent()
    .filter((line) => line.text === text)
    .at(-1)?.id;
  if (id === undefined) throw new Error('expected that line sent');
  return id;
};

const TRACKERS: readonly {
  readonly tracker: string;
  readonly both: () => Promise<Playing>;
}[] = [
  {
    tracker: 'the scripted tracker',
    both: async () => {
      const talk = await replaced();
      const { h } = talk;
      return {
        ...talk,
        play: (upTo) => {
          h.tracker.finish(sentAs(h, COFFEE_GONE));
          if (upTo === 'the end') h.tracker.finish(sentAs(h, readbackNow(h)));
        },
        heard: () => h.armReadback(),
      };
    },
  },
  {
    tracker: 'the event tracker',
    both: async () => {
      const resolver = wordsResolver();
      const h = await staffedCall({
        parts: (real) => ({ ...real, resolver }),
        track: () =>
          createEventPlaybackTracker({
            clock: { now: () => 0 },
            logger: createLogger({ destination: createLineCapture().destination }),
          }),
      });
      const arrive = (...wires: readonly Wire[]): void => {
        for (const wire of wires) h.callSession.onMessage(inbound(wire));
      };
      arrive(...playedOut(...h.said()));
      let played = h.said().length;
      const heard = async (): Promise<void> => {
        for (let waited = 0; h.said().length === played; waited += 100) {
          expect(waited, 'it is read again').toBeLessThan(10_000);
          await h.settle(100);
        }
        arrive(...playedOut(...h.said().slice(played)));
        played = h.said().length;
        await h.settle(GUARD_MS);
      };
      const talk = { h, resolver };
      expect(await asksFor(talk, COFFEE, TO_ONE)).toEqual([readbackNow(h)]);
      await heard();
      expect(await asksFor(talk, RICE, REMOVE)).toEqual([COFFEE_GONE, readbackNow(h)]);
      return {
        ...talk,
        play: (upTo) => {
          const [line = '', reading = ''] = h.said().slice(played);
          played = h.said().length;
          if (upTo === 'the end') {
            arrive(...playedOut(line, reading));
            return;
          }
          const [first = ''] = sentencesOf(reading);
          arrive(SPEECH_ON, ...sentencesOf(line).map(piece));
          if (upTo === 'a part of the reading') arrive(piece(first));
          // The key, or the voice, cuts off what is being said.
          arrive(...cutOff(upTo === 'the line' ? first.slice(0, 3) : 'The bill'));
        },
        heard,
      };
    },
  },
];

const ANSWERS = [
  {
    answer: 'a 1',
    early: (h: ConversationHarness) => {
      h.press('1');
      return Promise.resolve();
    },
    fresh: async (h: ConversationHarness) => void (await pressKey(h, '1')),
  },
  {
    answer: 'a yes',
    early: (h: ConversationHarness) => h.utter('Yes.', 0, 100),
    fresh: async (h: ConversationHarness) => {
      await h.utter('Yes.');
      await h.settle();
    },
  },
] as const;

const WHEN = [
  { when: 'before anything was played', upTo: null },
  { when: 'once the line was played', upTo: 'the line' },
  { when: 'during the reading', upTo: 'a part of the reading' },
  { when: 'in the guard window after the reading', upTo: 'the end' },
] as const;

const EARLY = TRACKERS.flatMap((tracker) =>
  ANSWERS.flatMap((answer) => WHEN.map((when) => ({ ...tracker, ...answer, ...when }))),
);

describe('[T06][F05] consent to a request read back in place of another', () => {
  it.each(EARLY)(
    '[T06][F05] $tracker, $answer $when sends nothing; a fresh one after the whole reading sends the new request, once',
    async ({ both, upTo, early, fresh }) => {
      const { h, play, heard } = await both();
      if (upTo !== null) play(upTo);
      expect(pendingOf(h).state, 'the gate has not armed').toBe('reading');
      await early(h);
      await h.settle(1_000);
      expect(sends(h), 'sent by an answer that came too early').toBe(0);
      h.fresh();
      // A line about the key may be said, and heard, before the reading that comes again.
      for (let more = 0; more < 3 && pendingOf(h).state !== 'armed'; more += 1) await heard();
      expect(pendingOf(h).state).toBe('armed');
      expect(sends(h)).toBe(0);
      h.fresh();
      await fresh(h);
      onlyTheRiceWasSent(h);
      h.press('1');
      await h.utter('Yes.');
      await h.settle(60_000);
      onlyTheRiceWasSent(h);
      expect(goneLines(h)).toEqual([COFFEE_GONE]);
    },
  );

  it.each(TRACKERS)(
    '[T06][F05] $tracker: the line played to its end does not arm the gate; the end of the reading does, after the guard window, with no interruption counted',
    async ({ both }) => {
      const { h, play } = await both();
      play('the end');
      await h.settle(GUARD_MS - 1);
      expect(pendingOf(h)).toMatchObject({ state: 'reading', interruptions: 0 });
      await h.settle(1);
      expect(pendingOf(h)).toMatchObject({ state: 'armed', interruptions: 0 });
      await pressKey(h, '1');
      onlyTheRiceWasSent(h);
    },
  );

  it('[T06][F05] the scripted tracker, the line alone finished: the gate waits on, however long', async () => {
    const { h } = await replaced();
    h.tracker.finish(sentAs(h, COFFEE_GONE));
    await h.settle(GUARD_MS * 3);
    expect(pendingOf(h).state).toBe('reading');
    expect(sends(h)).toBe(0);
  });
});
