import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { afterEach, describe, expect, it } from 'vitest';

import type { OpenQuestion } from '../../../services/facade.js';
import { CALLER_OFF, CALLER_ON, inbound, prompt } from '../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { openAnswer } from '../../templates/query/index.js';
import { createResolver } from '../resolve/index.js';
import type { CashierAsk, Resolution } from '../types.js';
import { OFFER_LAPSE_MS } from './conversation.js';
import {
  COFFEE,
  HELP_ON_THE_BILL,
  TEA,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  pendingOf,
  pressKey,
  saidWithin,
  sayWords,
  sendRemoval,
  stageOf,
  wordsResolver,
  yesOrNoLine,
  type WordsResolver,
} from './key-lines-support.js';
import {
  GUARD_MS,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';

/*
 * What a call does with a question that neither the bill nor the store's list can answer, and with a
 * request for the cashier that changes no line (docs/FEATURES.md, F02, F04 and F05; docs/TEST_PLAN.md,
 * T06). For such a question alone the call says that it does not have the answer and offers, in the
 * same message, to ask the cashier. That offer is a question of the consent gate like every other: only
 * a yes or a 1 that the gate counts sends it. It is the one draft the call makes by itself, so it never
 * waits long: ten seconds of silence after its message was played end it, and any other words drop it.
 * On a call that is never told that the message was played, the silence counts from the end of the time
 * that the message takes by the call's estimate.
 *
 * Each call is on the sample basket with the fake facades, a real call session and a real consent
 * gate. The resolver answers as the test says, except where the test is about which item an offer
 * names: there the real resolver reads the words, and the model's reply is the test's.
 */

const NO_DATA = "I don't have that information.";
const TO_SEND = 'Please say yes to send it, or no to cancel it.';
const OFFER = `${NO_DATA} Ask the cashier a question about an item? ${TO_SEND}`;
const OFFER_ABOUT_TEA = `${NO_DATA} Ask the cashier about the tea? ${TO_SEND}`;
const LAPSED = 'All right, nothing was sent.';
const STILL_OPEN = `${NO_DATA} Your request is still open.`;
const FILTER_COFFEE = { sku: 'COF-F', variant: STANDARD_VARIANT } as const;

const ask = (about: OpenQuestion['ask'], items: OpenQuestion['items'] = []): OpenQuestion => ({
  ask: about,
  of: items.length > 0 ? 'named' : 'all',
  items,
  number: 0,
});
const questions = (...asked: OpenQuestion[]): Resolution => ({
  kind: 'questions',
  questions: asked,
  more: false,
});
const NOT_IN_THE_DATA = questions(ask('noData'));
const TOTAL = questions(ask('total'));
const cashier = (asked: CashierAsk): Resolution => ({ kind: 'cashier', asked });

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** Every call a test made: none may log a failed step, and no line of the log holds an item. */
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

/** The caller says something that the resolver takes as this. */
function says({ h, resolver }: Call, resolution: Resolution): Promise<string[]> {
  resolver.next = resolution;
  return sayWords(h, 'Some words of the caller.');
}

const sentRequests = (h: ConversationHarness): number => h.fakes.requests.sent().length;
const facadeCalls = (h: ConversationHarness, method: string): number =>
  h.fakes.calls.filter((made) => made.method === method).length;
const requestSteps = (h: ConversationHarness): string[] =>
  h.trace.filter((step) => step.startsWith('facade request.'));

/** Nothing was drafted or sent, and nothing waits for a yes. */
function nothingWaits(h: ConversationHarness): void {
  expect(h.callSession.gate.pending()).toBeNull();
  expect(h.fakes.draft.current()).toBeNull();
}

/** The offer is made and its message is heard to the end: the ten seconds run from here. */
async function offered(c: Call, words = OFFER, resolution = NOT_IN_THE_DATA): Promise<void> {
  expect(await says(c, resolution)).toEqual([words]);
  expect(pendingOf(c.h).subject.kind).toBe('draft');
  await hearToTheEnd(c.h);
}

/** What the answer to the total is from the bill now. */
const totalNow = (h: ConversationHarness): string =>
  openAnswer(h.fakes.query.view(), ask('total'), h.fakes.request.latest()).text;

describe('[F02][F05] a question that the data cannot answer, alone in its sentence', () => {
  it('[F02][T06] the short line and the offer are one message; nothing is sent by it, and a 1 after it was heard sends the topic, once', async () => {
    const c = await call();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    expect(stageOf(c.h)).toBe('reading');
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);

    await hearToTheEnd(c.h);
    const said = await pressKey(c.h, '1');
    expect(said).toEqual(['Sending your request.']);
    const [request, ...more] = c.h.fakes.requests.sent();
    expect(more).toEqual([]);
    expect(request).toMatchObject({ kind: 'topic', topic: 'itemQuestion' });
    expect(facadeCalls(c.h, 'request.submit')).toBe(1);
    expect(c.h.callSession.gate.pending()).toBeNull();
  });

  it('[F02][T06] a clear yes after the message was heard sends it, once', async () => {
    const c = await call();
    await offered(c);
    await c.h.utter('Yes.');
    await c.h.settle();
    expect(sentRequests(c.h)).toBe(1);
    expect(c.h.fakes.requests.sent()[0]).toMatchObject({ kind: 'topic', topic: 'itemQuestion' });
    expect(c.h.fresh()).toEqual(['Sending your request.']);
  });

  it('[F02] a question that names one item on the bill: the offer is about that item', async () => {
    const c = await call();
    const tea = lineOf(c.h, TEA);
    const about = questions(ask('noData', [{ sku: tea.item.sku, variant: tea.item.variant }]));
    await offered(c, OFFER_ABOUT_TEA, about);
    await pressKey(c.h, '1');
    expect(c.h.fakes.requests.sent()).toHaveLength(1);
    expect(c.h.fakes.requests.sent()[0]).toMatchObject({
      kind: 'topic',
      topic: 'itemQuestion',
      lineId: tea.lineId,
    });
  });

  it('[F02] an item that is not on the bill, or more than one item: the offer names none', async () => {
    for (const items of [
      [FILTER_COFFEE],
      [COFFEE, TEA].map((sku) => ({ sku, variant: STANDARD_VARIANT })),
    ]) {
      const c = await call();
      expect(await says(c, questions(ask('noData', items)))).toEqual([OFFER]);
    }
  });

  it('[T06] a no cancels it: nothing is sent, and the draft is gone', async () => {
    const c = await call();
    await offered(c);
    const said = await pressKey(c.h, '2');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/nothing was sent/iu);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] a 1 before the message was heard to its end sends nothing', async () => {
    const c = await call();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await pressKey(c.h, '1');
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });
});

describe('[F04][T06] the item of the offer is the one of the model’s reply that the words bear out, or none', () => {
  /** A call that resolves the words itself. The model replies with such a question about these items. */
  async function asksOf(
    words: string,
    replied: readonly string[],
    teaBefore: boolean,
  ): Promise<{ readonly h: ConversationHarness; readonly said: string[] }> {
    let labels = replied;
    let about: 'noData' | 'linePrice' = 'noData';
    const h = await staffedCall({
      parts: (real, deps) => ({
        ...real,
        resolver: createResolver({
          ...deps,
          intents: {
            provider: 'fake',
            propose: ({ candidates }) => {
              const refs = labels.map((label) => {
                const found = candidates.find((candidate) => candidate.label.startsWith(label));
                if (found === undefined) throw new Error('expected that item');
                return found.ref;
              });
              const question = { ask: about, of: 'named', refs, number: 0 } as const;
              return Promise.resolve({
                ok: true,
                intent: { kind: 'questions', questions: [question] },
              });
            },
          },
        }),
      }),
    });
    calls.push(h);
    if (teaBefore) {
      [labels, about] = [['Tea'], 'linePrice'];
      expect((await sayWords(h, 'How much is the tea?')).join(' ')).toMatch(/\btea\b/iu);
      [labels, about] = [replied, 'noData'];
    }
    return { h, said: await sayWords(h, words) };
  }

  it.each<readonly [string, string, boolean, readonly string[], 'tea' | 'no item']>([
    ['the words name it', 'When does the tea expire?', false, ['Tea'], 'tea'],
    ['the words point at the tea of before', 'When does this expire?', true, ['Tea'], 'tea'],
    ['the reply gives no item', 'When does this expire?', true, [], 'no item'],
    ['the words name another item', 'Is the bread fresh?', false, ['Rice'], 'no item'],
    ['nobody knows the item', 'When does the saffron expire?', false, ['Tea'], 'no item'],
    ['nothing was spoken of before', 'Is it fresh?', false, ['Tea'], 'tea'],
    ['several items', 'Are the bread and the tea fresh?', false, ['Bread', 'Tea'], 'no item'],
  ])('[F04][T06] %s: "%s"', async (_title, words, teaBefore, replied, item) => {
    const { h, said } = await asksOf(words, replied, teaBefore);
    expect(said).toEqual([item === 'tea' ? OFFER_ABOUT_TEA : OFFER]);
    expect(sentRequests(h)).toBe(0);

    await hearToTheEnd(h);
    await pressKey(h, '1');
    const [request, ...more] = h.fakes.requests.sent();
    expect(more).toEqual([]);
    expect(request).toMatchObject({ kind: 'topic', topic: 'itemQuestion' });
    const lineId = request !== undefined && 'lineId' in request ? request.lineId : undefined;
    expect(lineId).toBe(item === 'tea' ? lineOf(h, TEA).lineId : undefined);
  });
});

describe('[F02][F04] a plain question that the model takes for a request to ask the cashier', () => {
  /** What the model replies: such a topic for each of these items, null for one without an item. */
  type Topics = readonly (string | null)[];
  interface Scripted {
    readonly h: ConversationHarness;
    /** The caller says this, and the model replies so. */
    readonly says: (words: string, topics: Topics) => Promise<string[]>;
  }

  /** A call that resolves the words itself, with the instant coffee spoken of before. */
  async function scripted(): Promise<Scripted> {
    let topics: Topics = [];
    const h = await staffedCall({
      parts: (real, deps) => ({
        ...real,
        resolver: createResolver({
          ...deps,
          intents: {
            provider: 'fake',
            propose: ({ candidates }) => {
              const refOf = (label: string): string => {
                const found = candidates.find((candidate) => candidate.label.startsWith(label));
                if (found === undefined) throw new Error('expected that item');
                return found.ref;
              };
              const requests = topics.map((label) => ({
                kind: 'topicDraft' as const,
                topic: 'itemQuestion' as const,
                ...(label === null ? {} : { ref: refOf(label) }),
              }));
              const [only, ...more] = requests;
              if (only === undefined) {
                const ref = refOf('Instant');
                return Promise.resolve({
                  ok: true,
                  intent: { kind: 'query', field: 'linePrice', ref },
                });
              }
              return Promise.resolve({
                ok: true,
                intent: more.length === 0 ? only : { kind: 'several', requests, questions: [] },
              });
            },
          },
        }),
      }),
    });
    calls.push(h);
    expect((await sayWords(h, 'How much is the coffee?')).join(' ')).toMatch(/instant coffee/iu);
    return {
      h,
      says: (words, next) => {
        topics = next;
        return sayWords(h, words);
      },
    };
  }

  const COFFEE_QUANTITY = 'Instant coffee. Two packets are on the register.';

  it.each([
    ['Why two?', 'Instant', COFFEE_QUANTITY],
    ['Why are there two coffees?', 'Instant', COFFEE_QUANTITY],
    ['Why are there two coffees?', 'Tea', 'Do you mean instant coffee?'],
    ['Why two?', 'Tea', 'Which item do you mean?'],
    ['Why two?', null, 'Which item do you mean?'],
  ] as const)(
    '[F04][T04] "%s" (%s): "%s", nothing waits and nothing is drafted',
    async (words, label, answer) => {
      const { h, says: saysWith } = await scripted();
      expect(await saysWith(words, [label])).toEqual([answer]);
      nothingWaits(h);
      expect(facadeCalls(h, 'draft.createTopic')).toBe(0);

      // A 1 after it answers nothing, and nothing lapses.
      await pressKey(h, '1');
      expect(await saidWithin(h, 2 * OFFER_LAPSE_MS)).not.toContain(LAPSED);
      expect(sentRequests(h)).toBe(0);
      expect(requestSteps(h)).toEqual([]);
    },
  );

  /** A question that the data cannot answer: the one message with the offer, heard to its end. */
  const OFFERED = [
    ['Is the tea strong?', 'Tea', OFFER_ABOUT_TEA],
    ['Can you tell me if the tea is strong?', 'Tea', OFFER_ABOUT_TEA],
    ['Is the tea strong?', 'Instant', OFFER],
    ['When does the saffron expire?', null, OFFER],
  ] as const;

  it.each(OFFERED)(
    '[F04][T06] "%s" (%s) gets "%s", which a yes sends, once',
    async (words, label, offer) => {
      const { h, says: saysWith } = await scripted();
      expect(await saysWith(words, [label])).toEqual([offer]);
      expect(sentRequests(h)).toBe(0);
      await hearToTheEnd(h);
      await h.utter('Yes.');
      await h.settle();
      const [request, ...more] = h.fakes.requests.sent();
      expect(more).toEqual([]);
      expect(request).toMatchObject({ kind: 'topic', topic: 'itemQuestion' });
      const lineId = request !== undefined && 'lineId' in request ? request.lineId : undefined;
      expect(lineId).toBe(offer === OFFER_ABOUT_TEA ? lineOf(h, TEA).lineId : undefined);
    },
  );

  it.each(OFFERED)(
    '[F04][T06] "%s" (%s) gets "%s", which a no cancels',
    async (words, label, offer) => {
      const { h, says: saysWith } = await scripted();
      expect(await saysWith(words, [label])).toEqual([offer]);
      await hearToTheEnd(h);
      await h.utter('No.');
      await h.settle();
      expect(h.fresh().join(' ')).toMatch(/nothing was sent/iu);
      nothingWaits(h);
      expect(await saidWithin(h, 2 * OFFER_LAPSE_MS)).toEqual([]);
      expect(sentRequests(h)).toBe(0);
      expect(requestSteps(h)).toEqual([]);
    },
  );

  it.each(OFFERED)(
    '[F04][T06] "%s" (%s) gets "%s", which lapses after ten seconds of silence',
    async (words, label, offer) => {
      const { h, says: saysWith } = await scripted();
      expect(await saysWith(words, [label])).toEqual([offer]);
      await hearToTheEnd(h);
      expect((await saidWithin(h, OFFER_LAPSE_MS)).at(-1)).toBe(LAPSED);
      nothingWaits(h);
      await pressKey(h, '1');
      expect(sentRequests(h)).toBe(0);
      expect(requestSteps(h)).toEqual([]);
    },
  );

  it('[F04][T04] two plain questions in one sentence are answered in the order asked, with no offer', async () => {
    const { h, says: saysWith } = await scripted();
    const said = await saysWith('Is the tea strong, and why two coffees?', ['Instant', 'Tea']);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(new RegExp(`^${NO_DATA}.*two packets`, 'iu'));
    expect(said[0]).not.toMatch(/Ask the cashier/u);
    nothingWaits(h);
    expect(facadeCalls(h, 'draft.createTopic')).toBe(0);
  });

  it('[F04][T06] words that ask to have somebody asked are still read back as a request, which waits as every request', async () => {
    const { h, says: saysWith } = await scripted();
    const asked = `Ask the cashier about the tea? ${TO_SEND}`;
    expect(await saysWith('Can you ask if the tea is strong?', ['Tea'])).toEqual([asked]);
    await hearToTheEnd(h);
    expect(await saidWithin(h, OFFER_LAPSE_MS + 2_000)).not.toContain(LAPSED);
    expect(pendingOf(h).subject.kind).toBe('draft');
    expect(sentRequests(h)).toBe(0);
  });
});

describe('[F02][T06] the offer waits ten seconds of silence, and no longer', () => {
  it('[T06] at 9.9 seconds it still waits; at 10 it is dropped with "All right, nothing was sent.", and the request facade is never asked', async () => {
    const c = await call();
    await offered(c);
    // The message was reported as played before the guard window, which has passed since.
    const said = await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS - 100);
    expect(said, 'the gate asks for an answer meanwhile').toEqual([yesOrNoLine()]);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(c.h.fakes.draft.current()).not.toBeNull();

    expect(await saidWithin(c.h, 100)).toEqual([LAPSED]);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
    expect(facadeCalls(c.h, 'request.submit')).toBe(0);

    // A yes and a 1 afterwards have no question to answer.
    await pressKey(c.h, '1');
    c.h.speak('Yes.');
    await c.h.settle();
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] a spoken no ends it as the gate ends every request: nothing is sent, and nothing lapses afterwards', async () => {
    const c = await call();
    await offered(c);
    await c.h.utter('No.');
    await c.h.settle();
    const said = c.h.fresh();
    expect(said.join(' ')).toMatch(/nothing was sent/iu);
    expect(said).not.toContain(LAPSED);
    nothingWaits(c.h);
    expect(await saidWithin(c.h, 2 * OFFER_LAPSE_MS)).toEqual([]);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] a yes that did not count sends nothing and does not drop the offer: the gate reads it again, and the ten seconds start again once that reading was played', async () => {
    const c = await call();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    // Before the message was heard to its end: the yes cannot count.
    c.h.speak('Yes.');
    await c.h.settle();
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    const again = c.h.fresh();
    expect(again.at(-1)).toBe(OFFER);

    // Nothing counts while that reading is being said.
    expect(await saidWithin(c.h, OFFER_LAPSE_MS)).not.toContain(LAPSED);
    expect(c.h.callSession.gate.pending()).not.toBeNull();
    await c.h.armReadback();
    c.h.fresh();
    const said = await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS);
    expect(said.at(-1)).toBe(LAPSED);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] a message that is still being said starts no count: nothing lapses ten seconds after it was sent, and nothing is sent', async () => {
    const c = await call();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, OFFER_LAPSE_MS);
    expect(c.h.said()).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });
});

describe('[F02][T06] a call that is never told that the offer was played to its end', () => {
  /** The time the offer's message is allowed to take, from the moment it is sent on a quiet call. */
  const ALLOWED_MS = estimatedSpeakingMs(OFFER);

  /** A call on which everything said so far is over, so that the message is said at once. */
  async function quietCall(options: ConversationHarnessOptions = {}): Promise<Call> {
    const c = await call(options);
    await saidWithin(c.h, 60_000);
    c.h.tracker.finish();
    return c;
  }

  it('[T06] no report at all: the silence counts from the end of the time the message takes, and the offer is dropped ten seconds later, with nothing sent', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    const before = c.h.trace.length;

    expect(await saidWithin(c.h, ALLOWED_MS + OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(c.h.fakes.draft.current()).not.toBeNull();

    expect(await saidWithin(c.h, 100)).toEqual([LAPSED]);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(facadeCalls(c.h, 'request.submit')).toBe(0);
    expect(c.h.trace.slice(before).filter((step) => step.startsWith('facade request.'))).toEqual(
      [],
    );
    expect(
      c.h.capture.records().filter(({ event }) => event === 'offerLapsed'),
      'the same word in the log as for any lapse',
    ).toHaveLength(1);
  });

  it('[T06] the time the message is allowed makes no yes and no 1 count: the gate still has not heard it out, and only the drop follows', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    const waiting = pendingOf(c.h);
    await saidWithin(c.h, ALLOWED_MS + 1_000);
    c.h.fresh();
    // The count of the silence runs now. Nothing of the gate has changed by it.
    expect(pendingOf(c.h).id).toBe(waiting.id);
    expect(pendingOf(c.h).state).toBe(waiting.state);
    expect(pendingOf(c.h).state).not.toBe('armed');
    expect(stageOf(c.h)).toBe('reading');

    c.h.press('1');
    await c.h.settle();
    c.h.speak('Yes.');
    await c.h.settle();
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
    expect(facadeCalls(c.h, 'request.submit')).toBe(0);
  });

  it('[T06] a report that comes inside that time takes over: ten seconds from the report, as on any call', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, 5_000);
    await c.h.armReadback();
    c.h.fresh();
    expect(await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    // Long before the time the message was allowed, and ten seconds, are over.
    expect(5_000 + OFFER_LAPSE_MS).toBeLessThan(ALLOWED_MS + OFFER_LAPSE_MS - 1_000);
    expect((await saidWithin(c.h, 100)).at(-1)).toBe(LAPSED);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] a report that comes after that time counts the silence again from the report', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, ALLOWED_MS + 5_000);
    await c.h.armReadback();
    c.h.fresh();
    // Ten seconds after the allowed time nothing lapses: the count began again at the report.
    expect(await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect((await saidWithin(c.h, 100)).at(-1)).toBe(LAPSED);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[T06] a new reading that follows something the caller did starts that time again: only the latest one counts', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, ALLOWED_MS - 1_000);
    // A yes that cannot count: the gate reads the offer again.
    c.h.speak('Yes.');
    await c.h.settle();
    expect(c.h.fresh().at(-1)).toBe(OFFER);
    // The first reading's time is over long before this, and ten seconds more.
    expect(await saidWithin(c.h, ALLOWED_MS + OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[T06] a reading that is sent again while the caller did nothing starts nothing again: the offer is dropped ten seconds after the time its first reading takes', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, ALLOWED_MS + 5_000);
    // The call reads the question again by itself, as it does when it cannot tell that the first
    // reading was played to its end. Nobody has said or pressed anything.
    c.h.flow.lineSent?.(OFFER);
    expect(await saidWithin(c.h, 5_000 - 100)).not.toContain(LAPSED);
    expect(await saidWithin(c.h, 100)).toEqual([LAPSED]);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] the same inside the time the first reading is allowed: that time is not started again either', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, ALLOWED_MS - 1_000);
    c.h.flow.lineSent?.(OFFER);
    expect(await saidWithin(c.h, 1_000 + OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
    expect(await saidWithin(c.h, 100)).toEqual([LAPSED]);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[T06] such a reading that is reported as played to its end counts the silence from that report', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    await saidWithin(c.h, ALLOWED_MS + 5_000);
    const played = c.h.flow.lineSent?.(OFFER);
    await saidWithin(c.h, 4_000);
    played?.();
    expect(await saidWithin(c.h, OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(await saidWithin(c.h, 100)).toEqual([LAPSED]);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[T06] an answer given ahead queues the question behind its first reading: the time allowed is that of everything queued, and nothing lapses while the last reading is still being said', async () => {
    const c = await quietCall();
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    // An answer that cannot count, at once: the question is read again behind what is being said.
    c.h.speak('Yes.');
    await c.h.settle();
    const queued = c.h.fresh();
    expect(queued).toHaveLength(2);
    expect(queued.at(-1)).toBe(OFFER);
    expect(sentRequests(c.h)).toBe(0);
    // The first reading and everything queued behind it, by the same estimate.
    const takes = [OFFER, ...queued].reduce((sum, line) => sum + estimatedSpeakingMs(line), 0);
    expect(takes).toBeGreaterThan(2 * ALLOWED_MS);
    expect(await saidWithin(c.h, takes + OFFER_LAPSE_MS - 100)).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(await saidWithin(c.h, 100)).toEqual([LAPSED]);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[F02] on a call that reads its bill: an item scanned meanwhile is read once the offer was dropped, and not before', async () => {
    const c = await quietCall({ reads: true });
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    c.h.fakes.register.scan('COF-F');
    const meanwhile = await saidWithin(c.h, ALLOWED_MS + OFFER_LAPSE_MS - 100);
    expect(meanwhile.join(' ')).not.toMatch(/filter coffee/iu);
    expect(meanwhile).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');

    const after = await saidWithin(c.h, 30_000);
    expect(after[0]).toBe(LAPSED);
    expect(after.slice(1).join(' ')).toMatch(/filter coffee/iu);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] a request that the caller asked for is untouched in the same situation: it waits until its own time is over, and nothing is sent', async () => {
    for (const asked of [
      { kind: 'addition', item: FILTER_COFFEE, quantity: 1 },
      { kind: 'topic', topic: { topic: 'bag', lineId: null } },
    ] as const satisfies readonly CashierAsk[]) {
      const c = await quietCall();
      const [readback] = await says(c, cashier(asked));
      expect(readback).toMatch(/^Ask the cashier /u);
      const waiting = pendingOf(c.h);
      await saidWithin(c.h, estimatedSpeakingMs(readback ?? '') + OFFER_LAPSE_MS + 5_000);
      expect(c.h.said()).not.toContain(LAPSED);
      expect(pendingOf(c.h).id).toBe(waiting.id);
      expect(c.h.fakes.draft.current()?.draft.draftId).toBe(
        waiting.subject.kind === 'draft' ? waiting.subject.draftId : null,
      );

      // The request's own time: the gate ends it, as before.
      await saidWithin(c.h, 60_000);
      expect(c.h.said()).not.toContain(LAPSED);
      nothingWaits(c.h);
      expect(sentRequests(c.h)).toBe(0);
      expect(requestSteps(c.h)).toEqual([]);
    }
  });

  it('[T06] the caller is reported speaking at 10 seconds: no lapse, and the words decide', async () => {
    const c = await call();
    await offered(c);
    await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS - 1_000);
    c.h.callSession.onMessage(inbound(CALLER_ON));
    expect(await saidWithin(c.h, 1_500), 'past the ten seconds').not.toContain(LAPSED);
    expect(pendingOf(c.h).subject.kind).toBe('draft');

    // Other words: the offer is dropped with no word about it, and the words are answered.
    c.resolver.next = TOTAL;
    c.h.callSession.onMessage(inbound(CALLER_OFF));
    c.h.callSession.onMessage(inbound(prompt('Some words of the caller.')));
    await c.h.settle();
    const said = c.h.fresh();
    expect(said).toEqual([totalNow(c.h)]);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
    expect(await saidWithin(c.h, 2 * OFFER_LAPSE_MS)).toEqual([]);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[T06] the caller is reported speaking, and says yes: the yes is the gate’s to count, and the offer is sent only by it', async () => {
    const c = await call();
    await offered(c);
    await c.h.utter('Yes.', OFFER_LAPSE_MS - GUARD_MS - 400, 600);
    await c.h.settle();
    expect(c.h.said()).not.toContain(LAPSED);
    expect(sentRequests(c.h)).toBe(1);
    expect(facadeCalls(c.h, 'request.submit')).toBe(1);
  });

  it('[F02] other words drop it without a word about it, and are answered as if nothing had waited', async () => {
    const c = await call();
    await offered(c);
    expect(await says(c, TOTAL)).toEqual([totalNow(c.h)]);
    nothingWaits(c.h);
    expect(await saidWithin(c.h, 2 * OFFER_LAPSE_MS)).toEqual([]);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it.each(['Okay.', 'Yes please maybe.', 'Yes, no, wait.'])(
    '[T06] "%s" is no clear yes and no clear no: it sends nothing, and the offer is dropped as by any other words',
    async (words) => {
      const c = await call();
      await offered(c);
      c.resolver.next = { kind: 'recover', reason: 'invalid' };
      await c.h.utter(words);
      await c.h.settle();
      // What is said is what the resolver makes of the words, here that it could not use them: no
      // word of the offer, and no "Please say yes or no."
      expect(c.h.fresh()).toEqual(["Sorry, I didn't catch that. Please say it again."]);
      nothingWaits(c.h);
      expect(await saidWithin(c.h, 2 * OFFER_LAPSE_MS)).toEqual([]);
      expect(sentRequests(c.h)).toBe(0);
      expect(requestSteps(c.h)).toEqual([]);
    },
  );

  it('[F02] another question that the data cannot answer gets a new offer, and only that one waits', async () => {
    const c = await call();
    await offered(c);
    const first = c.h.fakes.draft.current()?.draft.draftId;
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([OFFER]);
    const second = c.h.fakes.draft.current()?.draft.draftId;
    expect(second).not.toBe(first);
    expect(pendingOf(c.h).subject).toEqual({ kind: 'draft', draftId: second });
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[F02] "Say that again." keeps the offer: it is read again, and the ten seconds start again once that reading was played', async () => {
    const c = await call();
    await offered(c);
    await saidWithin(c.h, 4_000);
    const again = await sayWords(c.h, 'Say that again.');
    expect(again).toEqual([OFFER]);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    // The first count no longer runs: nothing lapses ten seconds after the first reading.
    expect(await saidWithin(c.h, OFFER_LAPSE_MS)).not.toContain(LAPSED);
    expect(c.h.callSession.gate.pending()).not.toBeNull();

    await c.h.armReadback();
    c.h.fresh();
    const said = await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS);
    expect(said.at(-1)).toBe(LAPSED);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[F02] on a call that reads its bill: an item scanned while the offer waits is read once the offer has lapsed, and not before', async () => {
    const c = await call({ reads: true });
    await saidWithin(c.h, 60_000);
    c.h.tracker.finish();
    await offered(c);
    c.h.fakes.register.scan('COF-F');
    const meanwhile = await saidWithin(c.h, OFFER_LAPSE_MS - GUARD_MS - 100);
    expect(meanwhile.join(' ')).not.toMatch(/filter coffee/iu);
    expect(pendingOf(c.h).subject.kind).toBe('draft');

    const after = await saidWithin(c.h, 30_000);
    expect(after[0]).toBe(LAPSED);
    expect(after.slice(1).join(' ')).toMatch(/filter coffee/iu);
    nothingWaits(c.h);
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[F05] after the lapse the call goes on as before: help, and a request of the caller, work as ever', async () => {
    const c = await call();
    await offered(c);
    await saidWithin(c.h, OFFER_LAPSE_MS);
    c.h.fresh();
    expect(await sayWords(c.h, 'Help.')).toEqual([HELP_ON_THE_BILL.staffed]);
    await draftRemoval(c.h);
  });
});

describe('[F02] where no offer is made', () => {
  it('[F02] more than one question, or a question that can be answered: the answers, and no offer', async () => {
    const c = await call();
    const said = await says(c, questions(ask('noData'), ask('total')));
    expect(said).toHaveLength(1);
    expect(said[0]).not.toMatch(/Ask the cashier/u);
    nothingWaits(c.h);
    expect(await says(c, TOTAL)).toEqual([totalNow(c.h)]);
    nothingWaits(c.h);
  });

  it('[F02] a sentence that held more than could be taken up: no offer', async () => {
    const c = await call();
    const said = await says(c, { kind: 'questions', questions: [ask('noData')], more: true });
    expect(said.join(' ')).not.toMatch(/Ask the cashier/u);
    nothingWaits(c.h);
  });

  it('[F02][F06] with a request open: "I don’t have that information. Your request is still open.", and no second draft', async () => {
    const c = await call();
    const open = await sendRemoval(c.h);
    expect(await says(c, NOT_IN_THE_DATA)).toEqual([STILL_OPEN]);
    nothingWaits(c.h);
    expect(c.h.fakes.requests.sent()).toEqual([open]);
    expect(await saidWithin(c.h, OFFER_LAPSE_MS)).not.toContain(LAPSED);
  });

  it('[T06] with a confirmation waiting: no offer, the request that waits is untouched, and no silence ends it at ten seconds', async () => {
    const c = await call();
    const facts = await draftRemoval(c.h);
    await hearToTheEnd(c.h);
    const said = await says(c, NOT_IN_THE_DATA);
    expect(said.join(' ')).not.toMatch(/Ask the cashier a question/u);
    expect(pendingOf(c.h).subject).toEqual({ kind: 'draft', draftId: facts.draft.draftId });
    expect(c.h.fakes.draft.current()?.draft.draftId).toBe(facts.draft.draftId);

    await saidWithin(c.h, OFFER_LAPSE_MS + 1_000);
    expect(c.h.said()).not.toContain(LAPSED);
    expect(pendingOf(c.h).subject).toEqual({ kind: 'draft', draftId: facts.draft.draftId });
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[F02] a closed checkout, and a bill that cannot be checked: no offer, and no draft', async () => {
    for (const close of [
      (h: ConversationHarness) => h.fakes.register.setState('CLOSED'),
      (h: ConversationHarness) => h.fakes.register.setAvailability('stale'),
    ]) {
      const c = await call();
      close(c.h);
      await c.h.settle();
      c.h.fresh();
      const said = await says(c, NOT_IN_THE_DATA);
      expect(said.join(' ')).not.toMatch(/Ask the cashier/u);
      nothingWaits(c.h);
      expect(facadeCalls(c.h, 'draft.createTopic')).toBe(0);
    }
  });

  it('[F02] on a paused call: no offer is made, and one that waits ends with the pause and is never sent', async () => {
    const paused = await call();
    await pressKey(paused.h, '*');
    paused.resolver.next = NOT_IN_THE_DATA;
    paused.h.speak('Some words of the caller.');
    await paused.h.settle();
    expect(paused.h.fresh().join(' ')).not.toMatch(/Ask the cashier/u);
    nothingWaits(paused.h);

    const c = await call();
    await offered(c);
    await pressKey(c.h, '*');
    nothingWaits(c.h);
    await saidWithin(c.h, 2 * OFFER_LAPSE_MS);
    expect(c.h.said()).not.toContain(LAPSED);
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });
});

describe('[T06] the only draft the call makes by itself is the offer, and the lapse only drops it', () => {
  it('[T06] no resolution but the one question that the data cannot answer makes a draft that the caller did not ask for', async () => {
    const others: readonly Resolution[] = [
      TOTAL,
      questions(ask('line')),
      questions(ask('noData'), ask('noData')),
      { kind: 'refuse', reason: 'unsupported', item: null },
      { kind: 'recover', reason: 'timeout' },
      { kind: 'help' },
      { kind: 'abandoned' },
    ];
    for (const resolution of others) {
      const c = await call();
      await says(c, resolution);
      await saidWithin(c.h, 2 * OFFER_LAPSE_MS);
      expect(c.h.fakes.draft.current(), resolution.kind).toBeNull();
      expect(facadeCalls(c.h, 'draft.createTopic'), resolution.kind).toBe(0);
      expect(facadeCalls(c.h, 'draft.createAddition'), resolution.kind).toBe(0);
      expect(c.h.callSession.gate.pending(), resolution.kind).toBeNull();
    }
  });

  it('[T06] a request that the caller asked for is not an offer: ten seconds of silence after its readback end nothing, arm nothing and answer nothing', async () => {
    for (const asked of [
      { kind: 'addition', item: FILTER_COFFEE, quantity: 1 },
      { kind: 'topic', topic: { topic: 'bag', lineId: null } },
    ] as const satisfies readonly CashierAsk[]) {
      const c = await call();
      const [readback] = await says(c, cashier(asked));
      expect(readback).toMatch(/^Ask the cashier /u);
      await hearToTheEnd(c.h);
      const waiting = pendingOf(c.h);
      await saidWithin(c.h, OFFER_LAPSE_MS + 2_000);
      expect(c.h.said()).not.toContain(LAPSED);
      expect(pendingOf(c.h).id).toBe(waiting.id);
      expect(pendingOf(c.h).state).toBe('armed');
      expect(sentRequests(c.h)).toBe(0);
      expect(requestSteps(c.h)).toEqual([]);
    }
  });

  it('[T06] the lapse never asks the request facade, and never ends the request that is open', async () => {
    const c = await call();
    await offered(c);
    const before = c.h.trace.length;
    await saidWithin(c.h, OFFER_LAPSE_MS);
    expect(c.h.said()).toContain(LAPSED);
    const since = c.h.trace.slice(before);
    expect(since.filter((step) => step.startsWith('facade request.'))).toEqual([]);
    expect(since.filter((step) => step.startsWith('facade draft.create'))).toEqual([]);
    expect(sentRequests(c.h)).toBe(0);
  });
});

describe('[F04][F05] a request for the cashier that the caller asked for', () => {
  it('[F05][T06] an item of the store that is not on the bill: read back with its price, and one yes sends one request to add it', async () => {
    const c = await call();
    expect(await says(c, cashier({ kind: 'addition', item: FILTER_COFFEE, quantity: 1 }))).toEqual([
      `Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees? ${TO_SEND}`,
    ]);
    expect(sentRequests(c.h)).toBe(0);
    await hearToTheEnd(c.h);
    await c.h.utter('Yes.');
    await c.h.settle();
    const [request, ...more] = c.h.fakes.requests.sent();
    expect(more).toEqual([]);
    expect(request).toMatchObject({ kind: 'addItem', sku: 'COF-F', quantity: 1 });
  });

  it('[T06] no, a 1 that comes too early, and silence until the request’s time is over send nothing', async () => {
    const asked = cashier({ kind: 'addition', item: FILTER_COFFEE, quantity: 2 });
    const early = await call();
    await says(early, asked);
    await pressKey(early.h, '1');
    expect(sentRequests(early.h)).toBe(0);

    const no = await call();
    await says(no, asked);
    await hearToTheEnd(no.h);
    await pressKey(no.h, '2');
    nothingWaits(no.h);
    expect(sentRequests(no.h)).toBe(0);

    const silent = await call();
    await says(silent, asked);
    await hearToTheEnd(silent.h);
    await saidWithin(silent.h, 60_000);
    nothingWaits(silent.h);
    expect(sentRequests(silent.h)).toBe(0);
    expect(requestSteps(silent.h)).toEqual([]);
  });

  it('[T06] an answer that is neither a clear yes nor a clear no sends nothing, and the request still waits', async () => {
    const c = await call();
    await says(c, cashier({ kind: 'addition', item: FILTER_COFFEE, quantity: 1 }));
    await hearToTheEnd(c.h);
    const waiting = pendingOf(c.h).id;
    c.resolver.next = { kind: 'abandoned' };
    await c.h.utter('Yes, no, wait.');
    await c.h.settle();
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
    expect(pendingOf(c.h).id).toBe(waiting);
  });

  it('[F04] several requests in one sentence: what was left is named before the readback of the first, with these kinds among them', async () => {
    const c = await call();
    const tea = lineOf(c.h, TEA);
    const said = await says(c, {
      kind: 'cashier',
      asked: { kind: 'addition', item: FILTER_COFFEE, quantity: 1 },
      beside: {
        questions: [],
        more: false,
        left: [
          { what: 'remove', item: tea.item },
          { what: 'cashier', item: null },
        ],
      },
    });
    expect(said).toEqual([
      'I take one request at a time. Please ask again afterwards about removing tea and your request for the cashier.',
      `Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees? ${TO_SEND}`,
    ]);
    expect(pendingOf(c.h).subject.kind).toBe('draft');
    expect(sentRequests(c.h)).toBe(0);
  });

  it('[F05] the item came on the bill between the readback and the yes: nothing is sent, and the call says what the bill shows of it now', async () => {
    const c = await call();
    await says(c, cashier({ kind: 'addition', item: FILTER_COFFEE, quantity: 1 }));
    await hearToTheEnd(c.h);
    c.h.fakes.register.scan('COF-F');
    await c.h.settle();
    const said = c.h.fresh();
    expect(said).toContain('Nothing was sent. The bill shows one packet of filter coffee.');
    nothingWaits(c.h);
    await pressKey(c.h, '1');
    c.h.speak('Yes.');
    await c.h.settle();
    expect(sentRequests(c.h)).toBe(0);
    expect(requestSteps(c.h)).toEqual([]);
  });

  it('[F05][T06] each topic is read back in its own words and sent after one 1, with nothing of the caller’s words', async () => {
    for (const [topic, question] of [
      ['bag', 'Ask the cashier for a bag?'],
      ['packingHelp', 'Ask the cashier for help with packing?'],
      ['payment', 'Ask the cashier about paying?'],
      ['receipt', 'Ask the cashier about the receipt?'],
      ['wait', 'Ask the cashier to wait a moment?'],
      ['talk', 'Ask the cashier to talk with you?'],
      ['itemNotInStore', "Ask the cashier for an item that is not in the store's list?"],
      ['itemQuestion', 'Ask the cashier a question about an item?'],
      ['itemReplacement', 'Ask the cashier to replace an item?'],
    ] as const) {
      const c = await call();
      const asked = cashier({ kind: 'topic', topic: { topic, lineId: null } });
      expect(await says(c, asked), topic).toEqual([`${question} ${TO_SEND}`]);
      await hearToTheEnd(c.h);
      await pressKey(c.h, '1');
      expect(c.h.fakes.requests.sent(), topic).toHaveLength(1);
      expect(c.h.fakes.requests.sent()[0], topic).toMatchObject({ kind: 'topic', topic });
      const logged = c.h.capture.textWithoutLoggerNumbers();
      expect(logged, topic).not.toMatch(/Some words of the caller/u);
      expect(c.h.said().join(' '), topic).not.toMatch(/Some words of the caller/u);
    }
  });

  it('[F04] "I can’t help with that" is not what the call says first for a request for the cashier', async () => {
    for (const asked of [
      { kind: 'topic', topic: { topic: 'talk', lineId: null } },
      { kind: 'topic', topic: { topic: 'payment', lineId: null } },
      { kind: 'addition', item: FILTER_COFFEE, quantity: 1 },
    ] as const satisfies readonly CashierAsk[]) {
      const c = await call();
      const said = await says(c, cashier(asked));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/^Ask the cashier /u);
      expect(said.join(' ')).not.toMatch(/can't help/u);
    }
  });

  it('[F06] an open request of either kind is withdrawn by voice after its own offer, and with no failure logged', async () => {
    for (const [asked, offer] of [
      [
        { kind: 'addition', item: FILTER_COFFEE, quantity: 1 },
        'Do you want to withdraw your request to add filter coffee? Please say yes to withdraw it, or no to keep it.',
      ],
      [
        { kind: 'topic', topic: { topic: 'bag', lineId: null } },
        'Do you want to withdraw your request to the cashier? Please say yes to withdraw it, or no to keep it.',
      ],
    ] as const) {
      const c = await call();
      await says(c, cashier(asked));
      await hearToTheEnd(c.h);
      await pressKey(c.h, '1');
      c.h.tracker.finish();
      expect(sentRequests(c.h)).toBe(1);

      // Asking how the request stands is how a caller comes to the offer, as with the key 6.
      c.resolver.next = { kind: 'status' };
      const said = await sayWords(c.h, 'Some words of the caller.');
      expect(said.at(-1)).toBe(offer);
      expect(pendingOf(c.h).subject.kind).toBe('withdrawal');
      expect(facadeCalls(c.h, 'request.withdraw')).toBe(0);
      await hearToTheEnd(c.h);
      await c.h.utter('Yes.');
      await c.h.settle();
      expect(facadeCalls(c.h, 'request.withdraw')).toBe(1);
    }
  });
});
