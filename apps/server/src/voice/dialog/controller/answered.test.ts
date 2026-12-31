import { err } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type { DraftRefusal, VoiceFacades } from '../../../services/facade.js';
import { SILENCE_MS } from '../../session/call/silence.js';
import { createFailClosedPlaybackTracker } from '../../session/index.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { draftReadback } from '../../templates/readback/index.js';
import { createDraftDialog } from '../draft/index.js';
import type { WaitingSubject } from '../draft/waiting.js';
import type { Resolution } from '../types.js';
import {
  BREAD,
  COFFEE,
  HELP_IN_OTHER_WORDS,
  REPEAT_IN_OTHER_WORDS,
  RICE,
  TEA,
  coalesceMs,
  draftRemoval,
  hearToTheEnd,
  holdWaitMs,
  lineOf,
  offerWithdrawal,
  pendingOf,
  sendRemoval,
  stageOf,
  stopReplays,
  WAITING_HELP,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { catalogItem } from './menu-repeat-support.js';
import { GUARD_MS, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * The question of a request that waits for its answer comes back after the call has answered
 * something else (docs/FEATURES.md, F05 and section 6.5; docs/TEST_PLAN.md, T06). For every kind of
 * words that the call understands and answers while the request goes on waiting, in every state of it:
 * the caller hears the answer, which says nothing of what waits and names none of its keys, and then
 * the question, once; nothing is sent or withdrawn before that new reading was heard to its end and
 * the guard window has passed; and then one answer acts, once. After a question back, a new request or
 * a new offer, and once the call reads nothing more of its own accord, no such reading comes. Nor does
 * it after a change that is refused because the checkout is closed or the call is not connected to
 * one: what waits could not be sent there either. And the count of answers in a row that came to
 * nothing: two of any kinds bring the question with its keys, and an answered turn between them, with
 * the question after it, has it start again.
 *
 * What the call says by itself, such as an alert, brings no reading at once: that, and words that
 * asked for nothing the call can take up, are in spoken-answer.test.ts. A turn that a step failed on
 * is in failed-draft-step.test.ts and failed-turn.test.ts.
 *
 * Each call is a staffed call on the sample basket (two packets of instant coffee; rice, bread and
 * tea, one each), with repeat alerts on, and a resolver that answers as the test says, with no model.
 * Its tracker says that a reading was heard to its end only when the test says so.
 */

const REMOVAL =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const REMOVAL_WITH_KEYS =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Say yes or no, or press 1 for yes, 2 for no.';
const OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
const OFFER_WITH_KEYS =
  'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.';
const TOO_EARLY: Readonly<Record<WaitingSubject, string>> = {
  draft: 'That key came too early, so it did not count. Nothing was sent.',
  withdrawal: 'That key came too early, so it did not count. Your request was not withdrawn.',
};
const CANNOT_HELP = "I can't help with that.";
const UNCERTAIN =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';
const CANNOT_TELL =
  'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.';
/** Said in place of a draft's reading while the bill cannot be checked: no key, as none is due. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** In answer to speech: the status is asked for in words. */
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';

const TOTAL: Resolution = { kind: 'query', question: { field: 'total' } };
const HELP: Resolution = { kind: 'help' };
const STATUS: Resolution = { kind: 'status' };
const REPEAT: Resolution = { kind: 'repeat' };
const DROPPED: Resolution = { kind: 'abandoned' };
const UNSUPPORTED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };

/** Words that no closed list of the call reads: what they come to is the resolver's to say. */
const WORDS = 'Tell me something about my bill.';

/** What waits for the caller's answer, and what the call says and does about it. */
interface Waits {
  readonly what: string;
  readonly subject: WaitingSubject;
  /** Brings a call to it: its question has been sent, and is being read. */
  readonly open: (h: ConversationHarness) => Promise<void>;
  readonly question: string;
  /** The question once its keys are due. */
  readonly withKeys: string;
  /** Said before the question for a yes, or a 1, that did not count. */
  readonly notCounted: string;
  /** Said in its place for a yes that may have come too early. */
  readonly tooEarly: string;
  /** The step that a consent takes, once. */
  readonly step: 'facade request.submit' | 'facade request.withdraw';
}

const DRAFT: Waits = {
  what: 'a request',
  subject: 'draft',
  open: async (h) => {
    await draftRemoval(h);
  },
  question: REMOVAL,
  withKeys: REMOVAL_WITH_KEYS,
  notCounted: 'Nothing was sent yet. Let me ask again.',
  tooEarly: 'That may have come too early, so nothing was sent. Let me ask again.',
  step: 'facade request.submit',
};

const WITHDRAWAL: Waits = {
  what: 'an offer to withdraw',
  subject: 'withdrawal',
  open: async (h) => {
    await sendRemoval(h);
    await offerWithdrawal(h);
  },
  question: OFFER,
  withKeys: OFFER_WITH_KEYS,
  notCounted: 'Your request was not withdrawn yet. Let me ask again.',
  tooEarly:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
  step: 'facade request.withdraw',
};

const BOTH = [DRAFT, WITHDRAWAL];

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** A staffed call with repeat alerts on and what waits being read. */
async function openedWith(waits: Waits): Promise<Call> {
  const resolver = wordsResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  resolver.next = { kind: 'alerts', repeats: true };
  expect(await answer(h, 'Tell me when an item is scanned twice.')).toEqual([
    'Repeat alerts are on. Two packets of instant coffee are on the register.',
  ]);
  await waits.open(h);
  return { h, resolver };
}

/** The caller says this, and the call answers: every line sent for it. */
async function answer(h: ConversationHarness, words: string, afterMs?: number): Promise<string[]> {
  expect(h.fresh(), 'lines sent before these words that the test did not read').toEqual([]);
  await h.utter(words, afterMs);
  await h.settle();
  return h.fresh();
}

/** The caller says words that come to this resolution: every line sent for them. */
async function answered(
  { h, resolver }: Call,
  resolution: Resolution,
  afterMs?: number,
): Promise<string[]> {
  resolver.next = resolution;
  return answer(h, WORDS, afterMs);
}

/** One 1, and every line sent for it. */
async function press1(h: ConversationHarness): Promise<string[]> {
  expect(h.fresh(), 'lines sent before this 1 that the test did not read').toEqual([]);
  h.press('1');
  await h.settle(coalesceMs(h));
  return h.fresh();
}

/** Fails unless the request was sent, or withdrawn, by a consent so many times. */
function actedOn(h: ConversationHarness, { step }: Waits, times: 0 | 1): void {
  expect(
    h.trace.filter((entry) => entry === step),
    step,
  ).toHaveLength(times);
}

/** The request as the caller is told of it. */
function statusOf(h: ConversationHarness): string {
  return requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());
}

/* ------------------------------------------------------------------------------------------ *
 * The kinds of words that are understood and answered
 * ------------------------------------------------------------------------------------------ */

interface Kind {
  readonly kind: string;
  readonly resolution: (h: ConversationHarness) => Resolution;
  /** What the call answers, as it is said while what waits is about to be read again. */
  readonly line: string | ((h: ConversationHarness, waits: Waits) => string);
  /** What it is said about, when not both. */
  readonly only?: WaitingSubject;
}

const KINDS: readonly Kind[] = [
  {
    kind: 'the total',
    resolution: () => TOTAL,
    line: (h) => queryAnswer(h.fakes.query.view(), { field: 'total' }),
  },
  {
    kind: 'how many of an item',
    resolution: (h) => ({
      kind: 'query',
      question: { field: 'quantity', lineId: lineOf(h, TEA).lineId },
    }),
    line: 'Tea. One box is on the register.',
  },
  {
    kind: 'a refusal of something not on the bill',
    resolution: (h) => ({ kind: 'refuse', reason: 'notOnBill', item: catalogItem(h, 'COF-F') }),
    line: 'Filter coffee is not on the bill.',
  },
  {
    kind: 'a refusal of words that are no request',
    resolution: () => ({ kind: 'refuse', reason: 'notARequest', item: null }),
    line: 'I did not take that as a request. Nothing was sent.',
  },
  {
    kind: 'a refusal of a quantity out of range',
    resolution: () => ({ kind: 'refuse', reason: 'quantityOutOfRange', item: null }),
    line: 'A quantity must be from zero to ninety-nine. Nothing was sent.',
  },
  {
    kind: 'a refusal of the quantity that is on the bill already',
    resolution: (h) => ({ kind: 'refuse', reason: 'noChange', item: lineOf(h, COFFEE).item }),
    line: 'Nothing was sent. The bill shows two packets of instant coffee.',
  },
  {
    kind: 'a refusal while the bill cannot be read',
    resolution: () => ({ kind: 'refuse', reason: 'unavailable', item: null }),
    line: 'I cannot check the bill right now.',
  },
  {
    kind: 'a change that the draft dialog refuses, as it changes nothing',
    resolution: (h) => ({
      kind: 'change',
      change: {
        lineId: lineOf(h, COFFEE).lineId,
        proposal: { kind: 'setQuantity', quantity: lineOf(h, COFFEE).quantity },
      },
    }),
    line: 'Nothing was sent. The bill shows two packets of instant coffee.',
    only: 'draft',
  },
  {
    kind: 'a change that the draft dialog refuses, as a request is open',
    resolution: (h) => ({
      kind: 'change',
      change: { lineId: lineOf(h, RICE).lineId, proposal: { kind: 'remove' } },
    }),
    line: REQUEST_OPEN,
    only: 'withdrawal',
  },
  {
    kind: 'a question back about a change that is not asked, as a request is open',
    resolution: (h) => ({
      kind: 'clarify',
      question: { kind: 'howManyRemain', item: lineOf(h, RICE).item },
    }),
    line: REQUEST_OPEN,
    only: 'withdrawal',
  },
  {
    kind: 'the status, with no request to withdraw',
    resolution: () => STATUS,
    line: (h) => statusOf(h),
    only: 'draft',
  },
  {
    kind: 'the end of a watch, with none on',
    resolution: () => ({ kind: 'stopWatch' }),
    line: 'I am not following any item.',
  },
  {
    kind: 'a watch',
    resolution: (h) => ({ kind: 'watch', lineId: lineOf(h, TEA).lineId }),
    line: 'I am now following tea. I will tell you when it changes.',
  },
  {
    kind: 'an alert setting',
    resolution: () => ({ kind: 'alerts', repeats: false }),
    line: 'Repeat alerts are off.',
  },
  {
    kind: 'help',
    resolution: () => HELP,
    line: WAITING_HELP,
  },
];

/** Each kind with what it can be said about. */
const KIND_OF_EACH = BOTH.flatMap((waits) =>
  KINDS.filter(({ only }) => only === undefined || only === waits.subject).map((kind) => ({
    ...kind,
    what: waits.what,
    waits,
  })),
);

/** What the caller says for a kind, and what the call must then have said for it. */
async function saysKind(
  c: Call,
  { resolution, line, waits }: Pick<Kind, 'resolution' | 'line'> & { readonly waits: Waits },
  afterMs?: number,
): Promise<{ readonly said: readonly string[]; readonly expected: readonly string[] }> {
  c.resolver.marksQuestions = true;
  const said = await answered(c, resolution(c.h), afterMs);
  const words = typeof line === 'string' ? line : line(c.h, waits);
  return { said, expected: [words, waits.question] };
}

type StateName =
  | 'being read'
  | 'heard to its end'
  | 'interrupted, and about to be read again'
  | 'interrupted so often that it is not read again by itself';

/** A state that what waits can be in as the caller speaks. */
interface State {
  readonly state: StateName;
  readonly reach: (h: ConversationHarness, waits: Waits) => Promise<void>;
}

const STATES: readonly State[] = [
  { state: 'being read', reach: () => Promise.resolve() },
  { state: 'heard to its end', reach: (h) => hearToTheEnd(h) },
  {
    state: 'interrupted, and about to be read again',
    reach: async (h) => {
      h.interrupt();
      await h.settle();
      expect(h.fresh()).toEqual([]);
      expect(pendingOf(h).utteranceId).toBeNull();
    },
  },
  {
    state: 'interrupted so often that it is not read again by itself',
    reach: (h, waits) => stopReplays(h, () => waits.question),
  },
];

describe('[T06] the answer, and then the question again, once', () => {
  const CASES = KIND_OF_EACH.flatMap((kind) => STATES.map((state) => ({ ...kind, ...state })));

  it.each(CASES)(
    '[T06][F05] $what, $state: $kind: a 1 and a yes before the question was heard again do nothing, and one 1 after that acts, once',
    async ({ waits, reach, ...kind }) => {
      const c = await openedWith(waits);
      const { h } = c;
      await reach(h, waits);
      const before = pendingOf(h);
      const { said, expected } = await saysKind(c, { ...kind, waits }, 100);
      expect(said).toEqual(expected);
      expect(pendingOf(h), 'the same confirmation, being read').toEqual({
        ...before,
        state: 'reading',
        utteranceId: pendingOf(h).utteranceId,
        // Words over a reading cut into it, as ever. The new reading adds nothing to the count.
        interruptions: before.interruptions + (kind.state === 'being read' ? 1 : 0),
      });
      expect(pendingOf(h).utteranceId, 'its new reading').not.toBe(before.utteranceId);

      expect(await press1(h)).toEqual([TOO_EARLY[waits.subject]]);
      // The wait after the caller's words brings no reading of its own.
      await h.settle(holdWaitMs(h) - 1_000);
      expect(h.fresh(), 'a second reading').toEqual([]);
      // The first answer in a row that came to nothing, so the question comes without its keys.
      expect(await answer(h, 'Yes.', 100)).toEqual([waits.tooEarly, waits.question]);
      actedOn(h, waits, 0);

      await hearToTheEnd(h);
      h.press('1');
      await h.settle();
      expect(h.fresh()).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
      h.press('1');
      await h.settle(60_000);
      actedOn(h, waits, 1);
    },
  );

  it.each(KIND_OF_EACH)(
    '[T06][F05] $what, heard to its end: $kind: a yes after the question was heard again acts, once',
    async ({ waits, ...kind }) => {
      const c = await openedWith(waits);
      const { h } = c;
      await hearToTheEnd(h);
      const { said, expected } = await saysKind(c, { ...kind, waits });
      expect(said).toEqual(expected);
      await hearToTheEnd(h);
      actedOn(h, waits, 0);
      expect(await answer(h, 'Yes.')).toEqual([statusOf(h)]);
      actedOn(h, waits, 1);
      await answer(h, 'Yes.');
      await h.settle(60_000);
      actedOn(h, waits, 1);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: a 1 as that reading ends, before the guard window has passed, does nothing',
    async (waits) => {
      const c = await openedWith(waits);
      const { h } = c;
      await hearToTheEnd(h);
      await answered(c, TOTAL);
      h.tracker.finish(pendingOf(h).utteranceId ?? undefined);
      await h.settle(GUARD_MS - 1);
      expect(stageOf(h)).toBe('reading');
      h.press('1');
      actedOn(h, waits, 0);
      await h.settle(coalesceMs(h));
      expect(h.fresh()).toEqual([TOO_EARLY[waits.subject]]);
      expect(stageOf(h)).toBe('armed');
      await press1(h);
      actedOn(h, waits, 1);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: one answer after the other, each with the question after it',
    async (waits) => {
      const c = await openedWith(waits);
      const { h } = c;
      for (const kind of KIND_OF_EACH.filter((candidate) => candidate.waits === waits)) {
        const { said, expected } = await saysKind(c, kind);
        expect(said, kind.kind).toEqual(expected);
        expect(await press1(h), kind.kind).toEqual([TOO_EARLY[waits.subject]]);
      }
      actedOn(h, waits, 0);
      await hearToTheEnd(h);
      await press1(h);
      actedOn(h, waits, 1);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: the end of a watch that was on: the question comes after it too',
    async (waits) => {
      const c = await openedWith(waits);
      const { h } = c;
      await answered(c, { kind: 'watch', lineId: lineOf(h, BREAD).lineId });
      expect(await answered(c, { kind: 'stopWatch' })).toEqual([
        'I have stopped following bread.',
        waits.question,
      ]);
      actedOn(h, waits, 0);
    },
  );
});

describe('[T06] an answer that says why a fact cannot be given', () => {
  const WHY =
    'The total is unavailable right now, because the register has stopped sending updates.';

  /** The register falls silent, and the call has said so. */
  async function registerSilent(h: ConversationHarness): Promise<void> {
    h.fakes.register.setAvailability('stale');
    await h.settle(3_000);
    h.fresh();
  }

  it('[T06][F05] an offer to withdraw: the question comes after it, and only what follows that counts', async () => {
    const c = await openedWith(WITHDRAWAL);
    await hearToTheEnd(c.h);
    await registerSilent(c.h);
    expect(await answered(c, TOTAL)).toEqual([WHY, OFFER]);
    expect(await press1(c.h)).toEqual([TOO_EARLY.withdrawal]);
    actedOn(c.h, WITHDRAWAL, 0);
    await hearToTheEnd(c.h);
    await press1(c.h);
    actedOn(c.h, WITHDRAWAL, 1);
  });

  it('[T06][F05] a request, which cannot be read then: the line in place of its question comes after it, and nothing is sent until the question was heard', async () => {
    const c = await openedWith(DRAFT);
    await hearToTheEnd(c.h);
    await registerSilent(c.h);
    expect(await answered(c, TOTAL)).toEqual([WHY, WITHHELD]);
    await press1(c.h);
    actedOn(c.h, DRAFT, 0);
    c.h.fakes.register.setAvailability(null);
    await c.h.settle(3_000);
    c.h.fresh();
    expect((await answered(c, TOTAL)).at(-1)).toBe(REMOVAL);
    actedOn(c.h, DRAFT, 0);
    await hearToTheEnd(c.h);
    await press1(c.h);
    actedOn(c.h, DRAFT, 1);
  });
});

describe('[T06] no reading for these', () => {
  it.each(BOTH)(
    '[T06][F05] $what: a question back that the call asks: that question alone, and nothing is acted on by a double press of 1',
    async (waits) => {
      const c = await openedWith(waits);
      await hearToTheEnd(c.h);
      expect(
        await answered(c, { kind: 'clarify', question: { kind: 'whichItem', items: [] } }),
      ).toEqual(['Which item do you mean?']);
      expect(stageOf(c.h)).toBe('armed');
      c.h.press('1');
      c.h.press('1');
      await c.h.settle(coalesceMs(c.h));
      expect(c.h.fresh()).toEqual([waits.notCounted, waits.question]);
      actedOn(c.h, waits, 0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: words that the call reads as a wish to hear the last part again: the question alone, read again as for a repeat, and nothing is acted on before that reading was heard to its end',
    async (waits) => {
      const { h, resolver } = await openedWith(waits);
      await hearToTheEnd(h);
      const before = pendingOf(h);
      resolver.next = REPEAT;
      expect(await answer(h, REPEAT_IN_OTHER_WORDS)).toEqual([waits.question]);
      expect(pendingOf(h).id).toBe(before.id);
      expect(stageOf(h)).toBe('reading');
      expect(h.reasons.at(-1), 'the reason the turn was reported with').toBe('repeat');
      h.press('1');
      await h.settle(coalesceMs(h));
      expect(h.fresh()).toEqual([TOO_EARLY[waits.subject]]);
      actedOn(h, waits, 0);
    },
  );

  it('[T06][F05] a new request in place of the one that waited: which one is gone, then its own question, once', async () => {
    const c = await openedWith(DRAFT);
    await hearToTheEnd(c.h);
    const before = pendingOf(c.h);
    const said = await answered(c, {
      kind: 'change',
      change: { lineId: lineOf(c.h, RICE).lineId, proposal: { kind: 'remove' } },
    });
    const facts = c.h.fakes.draft.current();
    if (facts === null) throw new Error('expected a draft');
    expect(said).toEqual([
      'Your request for instant coffee was cancelled. Nothing was sent.',
      draftReadback(facts),
    ]);
    expect(pendingOf(c.h).id).not.toBe(before.id);
    await c.h.settle(holdWaitMs(c.h));
    expect(c.h.fresh()).toEqual([]);
  });

  it('[T06][F05] the status while an offer waits: the status and a new offer, whose question comes once', async () => {
    const c = await openedWith(WITHDRAWAL);
    await hearToTheEnd(c.h);
    const before = pendingOf(c.h);
    expect(await answered(c, STATUS)).toEqual([statusOf(c.h), OFFER]);
    expect(pendingOf(c.h).id).not.toBe(before.id);
    await press1(c.h);
    actedOn(c.h, WITHDRAWAL, 0);
  });

  it('[T06][F05] an answer with nothing waiting is the answer alone', async () => {
    const resolver = wordsResolver();
    const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
    expect(await answered({ h, resolver }, TOTAL)).toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
    ]);
    await h.settle(60_000);
    expect(h.fresh()).toEqual([]);
  });

  it('[T06][F05] once the call has said that it cannot tell whether the question was heard, answers are said alone, and no key or yes sends the request', async () => {
    const resolver = wordsResolver();
    const h = await staffedCall({
      track: () => createFailClosedPlaybackTracker(),
      parts: (real) => ({ ...real, resolver }),
    });
    const c = { h, resolver };
    await DRAFT.open(h);
    expect(await answer(h, 'Yes.')).toEqual([UNCERTAIN, REMOVAL]);
    expect(await answer(h, 'Yes.')).toEqual([UNCERTAIN, REMOVAL_WITH_KEYS]);
    expect(await answer(h, 'Yes.')).toEqual([CANNOT_TELL]);
    expect(await answered(c, TOTAL)).toEqual([
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
    ]);
    resolver.next = HELP;
    expect(await answer(h, HELP_IN_OTHER_WORDS)).toHaveLength(1);
    expect(await answer(h, 'Yes.')).toEqual([CANNOT_TELL]);
    await press1(h);
    await press1(h);
    await h.settle(60_000);
    actedOn(h, DRAFT, 0);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A change that finds no open checkout
 * ------------------------------------------------------------------------------------------ */

/** Why a change asked for now has no checkout to go to. */
type NoCheckout = Extract<DraftRefusal, 'basketClosed' | 'notLinked'>;

const REFUSED: Readonly<Record<NoCheckout, string>> = {
  basketClosed: 'The checkout is closed. Nothing was sent.',
  notLinked: 'This call is not connected to a checkout. Nothing was sent.',
};

/** What a consent gets then: the request is refused as the change was. */
const CONSENT_REFUSED: Readonly<Record<NoCheckout, Readonly<Record<WaitingSubject, string>>>> = {
  basketClosed: {
    draft: REFUSED.basketClosed,
    withdrawal: 'Your request was not withdrawn, because the checkout is closed.',
  },
  notLinked: {
    draft: REFUSED.notLinked,
    withdrawal: 'Your request was not withdrawn, because this call is not connected to a checkout.',
  },
};

const INTERRUPTED: Readonly<Record<WaitingSubject, string>> = {
  draft: 'The message was interrupted, so that key did not count. Nothing was sent.',
  withdrawal:
    'The message was interrupted, so that key did not count. Your request was not withdrawn.',
};

/** What a key gets once the question is not read again by itself. */
const STOPPED: Readonly<Record<WaitingSubject, string>> = {
  draft:
    'That key did not count. Nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  withdrawal:
    'That key did not count. Your request was not withdrawn. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
};

/** A call as `openedWith` brings it about, whose checkout can go away. */
interface CallWithCheckout extends Call {
  /** From now on every draft, send and withdrawal is refused for this reason. */
  readonly closeAs: (reason: NoCheckout) => void;
  /** The sends and withdrawals asked for, and refused, since then. */
  readonly refused: readonly string[];
}

async function openedWithCheckout(waits: Waits): Promise<CallWithCheckout> {
  const resolver = wordsResolver();
  const refused: string[] = [];
  let gone: NoCheckout | null = null;
  const h = await staffedCall({
    parts: (real, deps) => {
      const { draft, request } = deps.facades;
      const facades: VoiceFacades = {
        ...deps.facades,
        draft: {
          ...draft,
          create: (lineId, proposal) =>
            gone === null ? draft.create(lineId, proposal) : err(gone),
        },
        request: {
          ...request,
          submit: (consent) => {
            if (gone === null) return request.submit(consent);
            refused.push('submit');
            return err(gone);
          },
          withdraw: (consent) => {
            if (gone === null) return request.withdraw(consent);
            refused.push('withdraw');
            return Promise.resolve(err(gone));
          },
        },
      };
      return { ...real, resolver, draft: createDraftDialog({ ...deps, facades }) };
    },
  });
  await waits.open(h);
  return {
    h,
    resolver,
    refused,
    closeAs: (reason) => {
      gone = reason;
    },
  };
}

describe('[T06] a change that finds no open checkout while something waits: the refusal alone', () => {
  interface Then {
    /** Whether the confirmation is armed after the refusal, as it was before the words. */
    readonly armed: boolean;
    /** What a 1 right after the refusal gets. */
    readonly one: (reason: NoCheckout, subject: WaitingSubject) => string;
    /**
     * Whether the gate reads the question of its own accord once the wait after the caller's words
     * ends, as after any words that cut into a reading.
     */
    readonly replayed: boolean;
    /** What a yes right after the refusal gets before the question. */
    readonly yes: (waits: Waits) => string;
  }

  const THEN: Readonly<Record<StateName, Then>> = {
    'being read': {
      armed: false,
      one: (_reason, subject) => INTERRUPTED[subject],
      replayed: true,
      yes: ({ tooEarly }) => tooEarly,
    },
    'heard to its end': {
      armed: true,
      one: (reason, subject) => CONSENT_REFUSED[reason][subject],
      replayed: false,
      // It is begun so soon after the words before it that it is not known when it began.
      yes: ({ tooEarly }) => tooEarly,
    },
    'interrupted, and about to be read again': {
      armed: false,
      one: (_reason, subject) => INTERRUPTED[subject],
      replayed: true,
      yes: ({ tooEarly }) => tooEarly,
    },
    'interrupted so often that it is not read again by itself': {
      armed: false,
      one: (_reason, subject) => STOPPED[subject],
      replayed: false,
      yes: ({ notCounted }) => notCounted,
    },
  };

  const CASES = (['basketClosed', 'notLinked'] as const).flatMap((reason) =>
    BOTH.flatMap((waits) =>
      STATES.map((state) => ({
        reason,
        what: waits.what,
        waits,
        asks: waits.subject === 'draft' ? 'submit' : 'withdraw',
        ...state,
        ...THEN[state.state],
      })),
    ),
  );

  /** The caller asks for a change, which is refused for this reason: every line sent for it. */
  async function changeRefused(
    c: CallWithCheckout,
    { reason, waits, reach }: (typeof CASES)[number],
  ): Promise<string[]> {
    await reach(c.h, waits);
    c.closeAs(reason);
    return answered(
      c,
      {
        kind: 'change',
        change: { lineId: lineOf(c.h, RICE).lineId, proposal: { kind: 'remove' } },
      },
      100,
    );
  }

  /** The requests as they stand: none may be sent, and none withdrawn, once the checkout is gone. */
  function requestsOf(h: ConversationHarness): unknown {
    return { sent: [...h.fakes.requests.sent()], open: h.fakes.request.open() };
  }

  it.each(CASES)(
    '[T06][F05] $reason, $what, $state: the refusal and no question after it, and the confirmation stays as it was; a 1 then sends and withdraws nothing, and gets the line it gets in that state',
    async (row) => {
      const { reason, waits, asks, armed, one } = row;
      const c = await openedWithCheckout(waits);
      const { h } = c;
      const requests = requestsOf(h);
      expect(await changeRefused(c, row)).toEqual([REFUSED[reason]]);
      expect(stageOf(h) === 'armed', 'armed as before').toBe(armed);
      expect(pendingOf(h).utteranceId === null, 'no reading in flight').toBe(!armed);

      expect(await press1(h)).toEqual([one(reason, waits.subject)]);
      // Only a confirmation that was armed all along is consented to, and that is refused.
      expect(c.refused).toEqual(armed ? [asks] : []);
      await h.settle(60_000);
      expect(c.refused, 'nothing asked for later').toEqual(armed ? [asks] : []);
      expect(requestsOf(h)).toEqual(requests);
    },
  );

  it.each(CASES)(
    '[T06][F05] $reason, $what, $state: a yes right after the refusal sends and withdraws nothing: the question comes again, and a yes to that is refused as well',
    async (row) => {
      const { reason, waits, asks, yes } = row;
      const c = await openedWithCheckout(waits);
      const { h } = c;
      const requests = requestsOf(h);
      expect(await changeRefused(c, row)).toEqual([REFUSED[reason]]);
      // The refusal is the last thing said, not the question.
      expect(await answer(h, 'Yes.', 100)).toEqual([yes(waits), waits.question]);
      expect(c.refused).toEqual([]);

      await hearToTheEnd(h);
      expect(await answer(h, 'Yes.')).toEqual([CONSENT_REFUSED[reason][waits.subject]]);
      expect(c.refused).toEqual([asks]);
      await answer(h, 'Yes.');
      await h.settle(60_000);
      expect(c.refused, 'nothing asked for later').toEqual([asks]);
      expect(requestsOf(h)).toEqual(requests);
    },
  );

  it.each(CASES)(
    '[T06][F05] $reason, $what, $state: no question follows for these words; only a reading that was cut into comes again by itself, once',
    async (row) => {
      const { reason, waits, replayed } = row;
      const c = await openedWithCheckout(waits);
      const { h } = c;
      const requests = requestsOf(h);
      expect(await changeRefused(c, row)).toEqual([REFUSED[reason]]);
      // Shorter than the silence after which the gate reads an armed question again.
      await h.settle(SILENCE_MS - 1_000);
      expect(h.fresh()).toEqual(replayed ? [waits.question] : []);
      expect(c.refused).toEqual([]);
      expect(requestsOf(h)).toEqual(requests);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Two answers in a row that came to nothing
 * ------------------------------------------------------------------------------------------ */

interface Failure {
  readonly failure: string;
  /** The question has been read, or heard to its end. The first line said for it. */
  readonly fails: (c: Call, waits: Waits) => Promise<readonly string[]>;
  readonly line: (waits: Waits) => string;
}

const FAILURES: readonly Failure[] = [
  {
    failure: 'a yes that came too early',
    fails: ({ h }) => answer(h, 'Yes.'),
    line: ({ tooEarly }) => tooEarly,
  },
  {
    failure: 'a 1 while words are open',
    fails: async (c) => {
      await hearToTheEnd(c.h);
      expect(await answered(c, DROPPED), 'said for the words that the call drops').toEqual([]);
      return press1(c.h);
    },
    line: ({ notCounted }) => notCounted,
  },
  {
    failure: 'words that asked for nothing the call can take up',
    fails: (c) => answered(c, UNSUPPORTED),
    line: () => CANNOT_HELP,
  },
];

describe('[T06] two answers in a row that came to nothing, of any kinds', () => {
  const PAIRS = BOTH.flatMap((waits) =>
    FAILURES.flatMap((first) =>
      FAILURES.map((second) => ({
        what: waits.what,
        waits,
        one: first.failure,
        two: second.failure,
        first,
        second,
      })),
    ),
  );

  it.each(PAIRS)(
    '[T06][F05] $what: $one, then $two: the question comes with its keys; with an answered question between the two it does not',
    async ({ waits, first, second }) => {
      const inARow = await openedWith(waits);
      expect(await first.fails(inARow, waits)).toEqual([first.line(waits), waits.question]);
      expect(await second.fails(inARow, waits)).toEqual([second.line(waits), waits.withKeys]);
      actedOn(inARow.h, waits, 0);
      await hearToTheEnd(inARow.h);
      await press1(inARow.h);
      actedOn(inARow.h, waits, 1);

      const apart = await openedWith(waits);
      expect(await first.fails(apart, waits)).toEqual([first.line(waits), waits.question]);
      expect((await answered(apart, TOTAL)).at(-1)).toBe(waits.question);
      expect(await second.fails(apart, waits)).toEqual([second.line(waits), waits.question]);
      expect(await first.fails(apart, waits)).toEqual([first.line(waits), waits.withKeys]);
      actedOn(apart.h, waits, 0);
    },
  );
});
