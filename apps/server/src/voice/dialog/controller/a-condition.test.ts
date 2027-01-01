import type { Sku } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import type { OpenQuestion } from '../../../services/facade.js';
import { lineChange } from '../../../services/requests/test-support.js';
import { openAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import type { Beside, ProposedChange, Resolution } from '../types.js';
import {
  AFTER_MS,
  COFFEE,
  TEA,
  draftRemoval,
  hearToTheEnd,
  holdWaitMs,
  lineOf,
  pendingOf,
  saidWithin,
  sayWords,
  sendRemoval,
  stageOf,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { WITHOUT_THE_CONDITION } from './open-answers.js';
import { platformError } from './spoken-facts-support.js';
import { soloCall, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * A request that the caller tied to a condition, in a whole call (docs/FEATURES.md, F05 and section
 * 6.6; docs/TEST_PLAN.md, T06): the call says right before the readback that the condition is not
 * passed on, and everything else goes as for the same request said without one. So most tests are a
 * comparison of two calls: the one with the condition says that sentence more, and nothing else.
 *
 * Each call is on the sample basket (two packets of instant coffee; rice, bread and tea, one each),
 * with the fake facades, a real call session and consent gate, and a resolver that answers as the
 * test says.
 */

const CONDITION = "I can't pass on a condition, so this is the request without it.";
const COFFEE_GONE = 'Your request for instant coffee was cancelled. Nothing was sent.';
const TEA_READ =
  'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const LEFT_TEA_PRICE =
  'I take one request at a time. Please ask again afterwards about the price of tea.';

const TOTAL: OpenQuestion = { ask: 'total', of: 'all', items: [], number: 0 };

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** Every call a test made: none may log a failed step. */
const calls: ConversationHarness[] = [];
afterEach(() => {
  for (const { capture } of calls.splice(0)) {
    const faults = capture.records().filter(({ event }) => String(event).endsWith('Failed'));
    expect(faults, 'what the log says of a failed step').toEqual([]);
  }
});

const MODES = ['staffed', 'solo'] as const;
type Mode = (typeof MODES)[number];

async function linkedCall(mode: Mode = 'staffed'): Promise<Call> {
  const resolver = wordsResolver();
  const start = mode === 'solo' ? soloCall : staffedCall;
  const h = await start({ parts: (real) => ({ ...real, resolver }) });
  calls.push(h);
  return { h, resolver };
}

/** The removal of an item, with a condition or without one, and with what stood beside it. */
const removal = (c: Call, sku: Sku, conditional: boolean, beside?: Beside): Resolution => ({
  kind: 'change',
  change: { lineId: lineOf(c.h, sku).lineId, proposal: { kind: 'remove' } },
  ...(conditional ? { conditional } : {}),
  ...(beside === undefined ? {} : { beside }),
});

/** The total asked for and the price of tea left, beside the first request. */
const totalAndTea = (c: Call): Beside => ({
  questions: [TOTAL],
  more: false,
  left: [{ what: 'price', item: lineOf(c.h, TEA).item }],
});

function says({ h, resolver }: Call, resolution: Resolution): Promise<string[]> {
  resolver.next = resolution;
  return sayWords(h, 'Some words of the caller.');
}

const totalNow = ({ h }: Call): string => openAnswer(h.fakes.query.view(), TOTAL, null).text;
const sentKinds = ({ h }: Call): string[] =>
  h.fakes.requests.sent().map(({ kind, status }) => `${kind} ${status}`);

/** Every line without the sentence about the condition, and without a line that was that alone. */
const withoutIt = (lines: readonly string[]): string[] =>
  lines.map((words) => words.replace(CONDITION, '').trim()).filter((words) => words !== '');

/** Where the call stands: what the gate was told, what waits, what is drafted and what was sent. */
function stands(c: Call): unknown {
  const pending = c.h.callSession.gate.pending();
  return {
    reasons: c.h.reasons,
    understood: c.h.understood.length,
    pending: pending === null ? null : [pending.subject.kind, stageOf(c.h)],
    draft: c.h.fakes.draft.current()?.draft.kind ?? null,
    sent: sentKinds(c),
    steps: c.h.freshCalls(),
  };
}

/* ------------------------------------------------------------------------------------------ *
 * Where it is said
 * ------------------------------------------------------------------------------------------ */

describe('[F05] that a condition is not passed on is said right before the readback', () => {
  it.each(MODES)('[F05] %s: alone it is a line of its own, once', async (mode) => {
    const c = await linkedCall(mode);
    expect(WITHOUT_THE_CONDITION).toBe(CONDITION);
    expect(await says(c, removal(c, TEA, true))).toEqual([CONDITION, TEA_READ]);
    expect(stageOf(c.h)).toBe('reading');
    expect(c.h.queued.some(({ asksBack }) => asksBack === true)).toBe(false);
  });

  it.each(MODES)(
    '[F05] %s: with answers and a request that was left it is the last sentence of their line',
    async (mode) => {
      const c = await linkedCall(mode);
      expect(await says(c, removal(c, TEA, true, totalAndTea(c)))).toEqual([
        `${totalNow(c)} ${LEFT_TEA_PRICE} ${CONDITION}`,
        TEA_READ,
      ]);
    },
  );

  it('[F05] with nothing in what stood beside the request, it is as alone', async () => {
    const c = await linkedCall();
    const nothing: Beside = { questions: [], more: false, left: [] };
    expect(await says(c, removal(c, TEA, true, nothing))).toEqual([CONDITION, TEA_READ]);
  });

  it.each(MODES)(
    '[F05] %s: a request that the new one replaces is named first, then comes what stood beside, and the condition last',
    async (mode) => {
      for (const held of [false, true]) {
        const c = await linkedCall(mode);
        await draftRemoval(c.h);
        await hearToTheEnd(c.h);
        const beside = held ? totalAndTea(c) : undefined;
        expect(await says(c, removal(c, TEA, true, beside))).toEqual([
          COFFEE_GONE,
          held ? `${totalNow(c)} ${LEFT_TEA_PRICE} ${CONDITION}` : CONDITION,
          TEA_READ,
        ]);
        expect(sentKinds(c)).toEqual([]);
      }
    },
  );

  it('[F05] a request that only corrects the one that waits names none, and has the condition before its readback', async () => {
    const c = await linkedCall();
    await draftRemoval(c.h);
    await hearToTheEnd(c.h);
    const change: ProposedChange = {
      lineId: lineOf(c.h, COFFEE).lineId,
      proposal: { kind: 'setQuantity', quantity: 1 },
    };
    const said = await says(c, { kind: 'change', change, conditional: true });
    expect(said).toEqual([CONDITION, expect.stringMatching(/^Instant coffee, /u)]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Where it is not said
 * ------------------------------------------------------------------------------------------ */

describe('[F05] with no readback to follow, nothing is said of the condition', () => {
  const REFUSED: readonly {
    readonly why: string;
    readonly reach: (c: Call) => Promise<void> | void;
    readonly of: (c: Call) => ProposedChange;
  }[] = [
    {
      why: 'a request is open',
      reach: async ({ h }) => {
        await sendRemoval(h);
      },
      of: ({ h }) => ({ lineId: lineOf(h, TEA).lineId, proposal: { kind: 'remove' } }),
    },
    {
      why: 'the checkout is closed',
      reach: ({ h }) => {
        h.fakes.register.setState('CLOSED');
      },
      of: ({ h }) => ({ lineId: lineOf(h, TEA).lineId, proposal: { kind: 'remove' } }),
    },
    {
      why: 'the bill cannot be checked',
      reach: ({ h }) => {
        h.fakes.register.setAvailability('gap');
      },
      of: ({ h }) => ({ lineId: lineOf(h, TEA).lineId, proposal: { kind: 'remove' } }),
    },
    {
      why: 'the quantity is what the bill shows',
      reach: () => undefined,
      of: ({ h }) => ({
        lineId: lineOf(h, TEA).lineId,
        proposal: { kind: 'setQuantity', quantity: 1 },
      }),
    },
    {
      why: 'the change is refused while another request waits for its yes',
      reach: async ({ h }) => {
        await draftRemoval(h);
        await hearToTheEnd(h);
      },
      of: ({ h }) => ({
        lineId: lineOf(h, TEA).lineId,
        proposal: { kind: 'setQuantity', quantity: 1 },
      }),
    },
  ];

  it.each(REFUSED.flatMap((each) => [false, true].map((held) => ({ ...each, held }))))(
    '[F05] $why (with something beside the request: $held): the same lines and steps as without a condition',
    async ({ reach, of, held }) => {
      const goes = async (conditional: boolean): Promise<unknown> => {
        const c = await linkedCall();
        const change = of(c);
        const beside = held ? { beside: totalAndTea(c) } : {};
        await reach(c);
        await c.h.settle(AFTER_MS);
        c.h.fresh();
        c.h.freshCalls();
        const said = await says(c, {
          kind: 'change',
          change,
          ...(conditional ? { conditional } : {}),
          ...beside,
        });
        expect(said.length).toBeGreaterThan(held ? 1 : 0);
        expect(said.join(' ')).not.toContain('condition');
        return { said, later: await saidWithin(c.h, AFTER_MS), stands: stands(c) };
      };
      expect(await goes(true)).toEqual(await goes(false));
    },
  );

  it('[F05] the bill can no longer be checked as the line is sent: no word of it, and the line in place of the readback follows', async () => {
    const goes = async (conditional: boolean): Promise<string[]> => {
      const c = await linkedCall();
      c.resolver.next = removal(c, TEA, conditional);
      c.h.speak('Some words of the caller.');
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      expect(c.h.callSession.gate.pending(), 'the readback was asked for').not.toBeNull();
      c.h.fakes.register.setAvailability('gap');
      return saidWithin(c.h, AFTER_MS);
    };
    const said = await goes(true);
    expect(said).toEqual(await goes(false));
    expect(said.join(' ')).not.toContain('condition');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What it changes: nothing
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the condition changes nothing about the request', () => {
  /** One input after the readback was asked for. */
  type Step = (c: Call) => Promise<unknown>;
  const heard: Step = ({ h }) => hearToTheEnd(h);
  const yes: Step = ({ h }) => h.utter('Yes.');
  const later: Step = ({ h }) => h.settle(AFTER_MS);

  const WAYS: readonly { readonly way: string; readonly steps: readonly Step[] }[] = [
    { way: 'a yes to the readback', steps: [heard, yes, later] },
    {
      way: 'a yes said too early, and one in time',
      steps: [({ h }) => h.utter('Yes.', 0, 100), later, ({ h }) => h.armReadback(), yes, later],
    },
    {
      way: 'a no, and 7 after it',
      steps: [heard, ({ h }) => h.utter('No.'), ({ h }) => key(h, '7')],
    },
    { way: '7 while it waits', steps: [heard, ({ h }) => key(h, '7'), later] },
    {
      way: '7 after the request was sent',
      steps: [heard, yes, later, ({ h }) => key(h, '7'), ({ h }) => key(h, '7')],
    },
    {
      way: 'the caller asks for it again in words',
      steps: [heard, ({ h }) => speak(h, 'Say that again.'), later],
    },
    {
      way: 'the caller cuts in, and the readback is read again',
      steps: [({ h }) => cut(h), ({ h }) => h.armReadback(), yes, later],
    },
    {
      way: 'three cuts, after which the replays stop',
      steps: [({ h }) => cut(h), ({ h }) => cut(h), ({ h }) => cut(h), later],
    },
    {
      way: 'words that cannot be taken up, twice',
      steps: [
        heard,
        (c) => unsupported(c),
        ({ h }) => h.armReadback(),
        (c) => unsupported(c),
        later,
      ],
    },
    { way: 'silence', steps: [heard, ({ h }) => h.settle(60_000)] },
  ];

  const key = async (h: ConversationHarness, pressed: '7'): Promise<void> => {
    h.press(pressed);
    await h.settle();
  };
  const speak = async (h: ConversationHarness, words: string): Promise<void> => {
    h.speak(words);
    await h.settle();
  };
  const cut = async (h: ConversationHarness): Promise<void> => {
    h.interrupt();
    await h.settle(holdWaitMs(h));
  };
  const unsupported = async ({ h, resolver }: Call): Promise<void> => {
    resolver.next = { kind: 'refuse', reason: 'unsupported', item: null };
    await speak(h, 'Some other words.');
  };

  const CASES = WAYS.flatMap((way) =>
    MODES.flatMap((mode) => [false, true].map((held) => ({ ...way, mode, held }))),
  );

  it.each(CASES)(
    '[T06][F05] $way, $mode, with something beside the request: $held. The sentence is said once, and every other line, step and report is as without the condition',
    async ({ steps, mode, held }) => {
      const goes = async (conditional: boolean): Promise<{ lines: string[]; end: unknown }> => {
        const c = await linkedCall(mode);
        c.h.freshCalls();
        const beside = held ? totalAndTea(c) : undefined;
        c.resolver.next = removal(c, TEA, conditional, beside);
        c.h.speak('Some words of the caller.');
        await c.h.settle();
        const lines = c.h.fresh();
        for (const step of steps) {
          await step(c);
          lines.push(...c.h.fresh());
        }
        return { lines, end: stands(c) };
      };
      const plain = await goes(false);
      const tied = await goes(true);
      expect(plain.lines.join(' ')).not.toContain(CONDITION);
      expect(tied.lines.filter((words) => words.includes(CONDITION))).toHaveLength(1);
      expect(tied.lines[0]).toContain(CONDITION);
      expect(withoutIt(tied.lines)).toEqual(plain.lines);
      expect(tied.end).toEqual(plain.end);
    },
  );

  it.each(MODES)(
    '[T06] %s: a yes too early sends nothing; one in time, after the readback was heard to its end, sends exactly one request, the plain one',
    async (mode) => {
      const c = await linkedCall(mode);
      const { h } = c;
      await says(c, removal(c, TEA, true, totalAndTea(c)));
      await h.utter('Yes.', 0, 100);
      await h.settle(AFTER_MS);
      expect(sentKinds(c), 'before the end of the readback').toEqual([]);
      h.fresh();
      await hearToTheEnd(h);
      const { subject } = pendingOf(h);
      expect(subject.kind).toBe('draft');
      await h.utter('Yes.');
      await h.settle();
      expect(h.fresh()[0]).toBe(
        requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view()),
      );
      const sent = h.fakes.requests.sent().map(lineChange);
      expect(sent.map(({ kind, lineId }) => [kind, lineId])).toEqual([
        ['remove', lineOf(h, TEA).lineId],
      ]);
      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      expect(h.fakes.requests.sent()).toHaveLength(1);
      expect(h.fakes.draft.current()).toBeNull();
    },
  );

  it('[T06] a yes to the request that waited before is none to the new one, whose readback comes after two more lines', async () => {
    const c = await linkedCall();
    await draftRemoval(c.h);
    await hearToTheEnd(c.h);
    const before = pendingOf(c.h).id;
    await says(c, removal(c, TEA, true));
    expect(pendingOf(c.h).id).not.toBe(before);
    await c.h.utter('Yes.', 0, 100);
    await c.h.settle(AFTER_MS);
    expect(sentKinds(c)).toEqual([]);
    c.h.fresh();
    await hearToTheEnd(c.h);
    await c.h.utter('Yes.');
    await c.h.settle();
    expect(c.h.fakes.requests.sent().map((sent) => lineChange(sent).lineId)).toEqual([
      lineOf(c.h, TEA).lineId,
    ]);
  });

  it('[F05] the line with the answers, worded again once the request is over or another one waits, leaves the condition out', async () => {
    const c = await linkedCall();
    const { h } = c;
    const from = h.queued.length;
    const [line] = await says(c, removal(c, TEA, true, totalAndTea(c)));
    const queued = h.queued.slice(from).find(({ states }) => states !== undefined);
    if (queued === undefined) throw new Error('expected the line with the answers');
    expect(line).toContain(CONDITION);
    await hearToTheEnd(h);
    const without = `${totalNow(c)} ${LEFT_TEA_PRICE}`;
    expect(queued.render(), 'the readback was heard').toBe(without);
    await h.utter('No.');
    await h.settle();
    h.fresh();
    expect(h.callSession.gate.pending()).toBeNull();
    expect(queued.render(), 'the request was cancelled').toBe(without);
    await draftRemoval(h);
    expect(queued.render(), 'another request is read back').toBe(without);
  });

  it('[F05] a copy of the lines after a platform error leaves the sentence out when it was a line of its own', async () => {
    const goes = async (conditional: boolean): Promise<string[]> => {
      const c = await linkedCall();
      await says(c, removal(c, TEA, conditional));
      platformError(c.h);
      return saidWithin(c.h, AFTER_MS);
    };
    expect(await goes(true)).toEqual(await goes(false));
  });

  it('[T03] the sentence states nothing of the bill: a line that ends with it states what its answers do', async () => {
    const c = await linkedCall();
    const from = c.h.queued.length;
    await says(c, removal(c, TEA, true, totalAndTea(c)));
    const queued = c.h.queued.slice(from).find(({ states }) => states !== undefined);
    expect(queued?.states?.()).toEqual([{ field: 'total' }]);
  });
});
