import { describe, expect, it, vi } from 'vitest';

import {
  createFailClosedPlaybackTracker,
  type CallFlow,
  type FlowConsentGate,
  type FlowSession,
} from '../../session/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import type { Resolution } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  COFFEE,
  askQuantity,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  offerWithdrawal,
  openMenu,
  pendingOf,
  pressKey,
  sendRemoval,
  stageOf,
  stopReplays,
} from './key-lines-support.js';
import {
  conversationHarness,
  scriptedResolver,
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
  type ScriptedResolver,
} from './test-support.js';

/*
 * "Okay", "sure", "right" and their like while a question waits for a yes or a no, on a whole call
 * (docs/FEATURES.md, F05 and section 6.5; docs/TEST_PLAN.md, T06). They show that the caller listens,
 * and are no yes: the caller is asked for a yes or a no and hears the question again, no model is
 * asked, and nothing is sent, cancelled or withdrawn. Where no yes could count, or where the words are
 * likely meant for something else, they go the way that any other sentence goes: each such place is
 * compared with a second call, brought to the same place, on which "Good morning." is said.
 */

const YES_OR_NO = 'Please say yes or no.';
const HOW_MANY = 'How many should remain?';
const CANNOT_HELP = "I can't help with that.";
const COFFEE_CHANGED =
  'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.';

const ENTRIES = ['okay', 'ok', 'sure', 'right', 'alright', 'all right', 'fine'];
/** Each entry as the platform may hand it over, said once and twice. */
const SAID = ENTRIES.flatMap((entry) => {
  const first = `${entry.charAt(0).toUpperCase()}${entry.slice(1)}`;
  return [`${first}.`, `${first}, ${entry}?`];
});

/** A sentence that is on no closed list of the call. */
const FOR_THE_MODEL = 'Good morning.';

const UNSUPPORTED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };

/** What waits for the caller's answer. */
interface Waits {
  readonly what: string;
  readonly open: (h: ConversationHarness) => Promise<void>;
  readonly question: string;
  /** The question once its keys are due. */
  readonly withKeys: string;
  /** For a yes that came before the question was heard to its end. */
  readonly tooEarly: string;
  readonly step: 'facade request.submit' | 'facade request.withdraw';
}

const DRAFT: Waits = {
  what: 'a request',
  open: async (h) => {
    await draftRemoval(h);
  },
  question:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
  withKeys:
    'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Say yes or no, or press 1 for yes, 2 for no.',
  tooEarly: 'That may have come too early, so nothing was sent. Let me ask again.',
  step: 'facade request.submit',
};

const WITHDRAWAL: Waits = {
  what: 'an offer to withdraw',
  open: async (h) => {
    await sendRemoval(h);
    await offerWithdrawal(h);
  },
  question:
    'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.',
  withKeys:
    'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.',
  tooEarly:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
  step: 'facade request.withdraw',
};

const BOTH = [DRAFT, WITHDRAWAL];

/** The caller says this, and the call answers: every line sent for it. */
async function answer(h: ConversationHarness, words: string): Promise<readonly string[]> {
  expect(h.fresh(), 'lines sent before these words that the test did not read').toEqual([]);
  await h.utter(words);
  await h.settle();
  return h.fresh();
}

/** How often a request was sent, or withdrawn, for what waits. */
const acts = (h: ConversationHarness, { step }: Waits): number =>
  h.trace.filter((entry) => entry === step).length;

/** A staffed call with the call's own resolver and the fake model, and what waits being read. */
async function opened(
  waits: Waits,
  options: Omit<ConversationHarnessOptions, 'start'> = {},
): Promise<ConversationHarness> {
  const h = await staffedCall(options);
  await waits.open(h);
  h.freshCalls();
  return h;
}

/* ------------------------------------------------------------------------------------------ *
 * The caller is asked for a yes or a no
 * ------------------------------------------------------------------------------------------ */

describe('[T06] "okay" and its like to a question that waits for a yes or a no', () => {
  it.each(BOTH.flatMap((waits) => SAID.map((words) => ({ what: waits.what, words, waits }))))(
    '[T06][F05] "$words" to $what heard to its end: the caller is asked for a yes or a no and hears the question; no model is asked, nothing is done, and a fresh yes after it counts once',
    async ({ waits, words }) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      const before = pendingOf(h).id;
      expect(await answer(h, words)).toEqual([YES_OR_NO, waits.question]);
      expect(pendingOf(h)).toMatchObject({ id: before, state: 'reading' });
      expect(h.freshCalls(), 'no dialog is asked, the resolver neither').toEqual([]);
      expect(h.intents.calls, 'how often the model was asked').toBe(0);
      expect(h.reasons.at(-1)).toBe('unclear');
      // Nothing is said by itself while the question plays: not "One moment.", which a wait brings.
      await h.settle(3_000);
      expect(h.fresh()).toEqual([]);
      expect(acts(h, waits)).toBe(0);

      await hearToTheEnd(h);
      expect(await answer(h, 'Yes.')).toEqual([
        requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view()),
      ]);
      expect(acts(h, waits)).toBe(1);
      expect(h.intents.calls).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: from the second in a row on the question comes with its keys, and a yes that does not count is one of the row',
    async (waits) => {
      const h = await opened(waits);
      await hearToTheEnd(h);
      expect(await answer(h, 'Okay.')).toEqual([YES_OR_NO, waits.question]);
      for (const words of ['Sure.', 'Okay.', 'Right.']) {
        await hearToTheEnd(h);
        expect(await answer(h, words), words).toEqual([YES_OR_NO, waits.withKeys]);
      }
      expect(acts(h, waits)).toBe(0);

      const mixed = await opened(waits);
      expect(await answer(mixed, 'Yes.')).toEqual([waits.tooEarly, waits.question]);
      expect(await answer(mixed, 'Okay.')).toEqual([YES_OR_NO, waits.withKeys]);
      expect(acts(mixed, waits)).toBe(0);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what: also over the question, and once it is no longer read by itself; a yes before the question was heard again does not count',
    async (waits) => {
      const over = await opened(waits);
      over.interrupt();
      expect(await answer(over, 'Okay.')).toEqual([YES_OR_NO, waits.question]);
      expect((await answer(over, 'Yes.'))[0]).toBe(waits.tooEarly);
      expect(acts(over, waits)).toBe(0);

      const stopped = await opened(waits);
      await stopReplays(stopped, () => waits.question);
      expect(await answer(stopped, 'Okay.')).toEqual([YES_OR_NO, waits.question]);
      expect(stageOf(stopped)).toBe('reading');
      expect(acts(stopped, waits)).toBe(0);
    },
  );

  it('[T06][F05] on a solo call too', async () => {
    const h = await soloCall();
    await draftRemoval(h);
    await hearToTheEnd(h);
    expect(await answer(h, 'Okay.')).toEqual([YES_OR_NO, DRAFT.question]);
    expect(h.intents.calls).toBe(0);
    expect(acts(h, DRAFT)).toBe(0);
  });

  it('[T06][F05] an offer to withdraw while the bill cannot be checked: it is read without the bill, so the same', async () => {
    const h = await opened(WITHDRAWAL);
    await hearToTheEnd(h);
    h.fakes.register.setAvailability('gap');
    expect(await answer(h, 'Okay.')).toEqual([YES_OR_NO, WITHDRAWAL.question]);
    expect(h.intents.calls).toBe(0);
    expect(acts(h, WITHDRAWAL)).toBe(0);
  });

  it.each(BOTH)(
    '[T06][F05] $what: the call’s own count of failures stays as it was',
    async (waits) => {
      /** What the second failure of the call gets, with nothing waiting any more. */
      const failedAfter = async (between: readonly string[]): Promise<readonly string[]> => {
        const resolver = scriptedResolver();
        const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
        await waits.open(h);
        for (const words of between) await answer(h, words);
        await answer(h, 'No.');
        resolver.next = { kind: 'recover', reason: 'timeout' };
        return answer(h, 'Tell me a story about a fox.');
      };
      expect(await failedAfter(['Okay.', 'Okay.', 'Okay.'])).toEqual(await failedAfter([]));
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The line is said only while what waits still does
 * ------------------------------------------------------------------------------------------ */

describe('[T06] the line that asks for a yes or a no, as it is sent', () => {
  it('[T06][F05] is not said once the request has ended, nor for another one that waits by then', async () => {
    const ended = await opened(DRAFT);
    await hearToTheEnd(ended);
    ended.speak('Okay.');
    ended.press('2');
    await ended.settle(5_000);
    expect(ended.fresh()).toEqual(['Request cancelled. Nothing was sent.']);

    const other = await opened(DRAFT);
    await hearToTheEnd(other);
    const { id, subject, targetVersion } = pendingOf(other);
    other.speak('Okay.');
    other.callSession.turns.begin().act(() => {
      other.view().gate.begin({
        subject,
        targetVersion,
        currentTargetVersion: () => targetVersion,
        readback: () => 'Another question?',
        expiresAt: other.scheduler.now() + 45_000,
      });
    });
    expect(pendingOf(other).id).not.toBe(id);
    await other.settle(1_000);
    expect(other.fresh()).toEqual(['Another question?']);
  });

  it('[T06][F05] a look at the bill that ends the request as the words arrive leaves them to the resolver, and the caller hears that the item changed', async () => {
    const resolver = scriptedResolver();
    const h = await opened(DRAFT, { parts: (real) => ({ ...real, resolver }) });
    await hearToTheEnd(h);
    const { query, register } = h.fakes;
    register.setAvailability('gap');
    register.setQuantity(COFFEE, 3);
    await h.settle();
    expect(h.fresh()).toEqual([]);
    const own = query.view.bind(query);
    vi.spyOn(query, 'view').mockImplementationOnce(() => {
      register.setAvailability(null);
      return own();
    });
    h.speak('Okay.');
    await h.settle(5_000);
    const said = h.fresh();
    expect(said).toContain(COFFEE_CHANGED);
    expect(said).not.toContain(YES_OR_NO);
    expect(resolver.calls()).toBe(1);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(acts(h, DRAFT)).toBe(0);
  });

  it.each(['Say that again.', '7'])(
    '[T06][F08] once the request has ended, a repeat by "%s" says the answer before that line, not nothing',
    async (repeat) => {
      const repeated = async (words: readonly string[]): Promise<readonly string[]> => {
        const h = await opened(DRAFT);
        await hearToTheEnd(h);
        for (const said of words) {
          await answer(h, said);
          await hearToTheEnd(h);
        }
        h.callSession.gate.end('laneReset');
        await h.settle(100);
        h.fresh();
        return repeat === '7' ? pressKey(h, '7') : answer(h, repeat);
      };
      const without = await repeated([]);
      expect(without.length).toBeGreaterThan(0);
      expect(await repeated(['Okay.'])).toEqual(without);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Where the words go the way of any other sentence
 * ------------------------------------------------------------------------------------------ */

interface Place {
  readonly h: ConversationHarness;
  readonly resolver: ScriptedResolver;
}

/** A place where the words are left to what any sentence gets, and how often the resolver is asked. */
interface LeftAlone {
  readonly place: string;
  readonly reach: () => Promise<Place>;
  readonly asked: 0 | 1;
}

/** A staffed call whose resolver answers as the test says. */
async function staffed(
  options: Omit<ConversationHarnessOptions, 'start' | 'parts'> = {},
): Promise<Place> {
  const resolver = scriptedResolver();
  const h = await staffedCall({ ...options, parts: (real) => ({ ...real, resolver }) });
  resolver.next = UNSUPPORTED;
  return { h, resolver };
}

/** The conversation over a view of the session whose gate cannot be read once `fails` says so. */
function unreadableGate(flow: CallFlow, fails: () => boolean): CallFlow {
  let wrapped: FlowSession | null = null;
  const view = (session: FlowSession): FlowSession => {
    const pending: FlowConsentGate['pending'] = () => {
      if (fails()) throw new Error('The gate cannot be read.');
      return session.gate.pending();
    };
    const gate = Object.create(session.gate, { pending: { value: pending } }) as FlowConsentGate;
    wrapped ??= Object.create(session, { gate: { value: gate } }) as FlowSession;
    return wrapped;
  };
  return {
    prompts: flow.prompts,
    started: (session) => {
      flow.started(view(session));
    },
    key: (key, session) => {
      flow.key(key, view(session));
    },
    digitsCollected: (entry, session) => {
      flow.digitsCollected(entry, view(session));
    },
    speech: (turn, session) => {
      flow.speech(turn, view(session));
    },
    consented: (confirmation, session) => {
      flow.consented(confirmation, view(session));
    },
    confirmationEnded: (confirmation, reason, session) => {
      flow.confirmationEnded(confirmation, reason, view(session));
    },
    gateKey: (result, pending, session) => {
      flow.gateKey?.(result, pending, view(session));
    },
    gateAnswer: (result, pending, session) => {
      flow.gateAnswer?.(result, pending, view(session));
    },
    ended: (source, session) => {
      flow.ended(source, view(session));
    },
  };
}

/** What waits was heard to its end, and then the call asked "How many should remain?". */
async function askedBack(waits: Waits, on?: Place): Promise<Place> {
  const { h, resolver } = on ?? (await staffed());
  await waits.open(h);
  await hearToTheEnd(h);
  resolver.next = {
    kind: 'clarify',
    question: { kind: 'howManyRemain', item: lineOf(h, COFFEE).item },
  };
  expect(await answer(h, 'I want fewer.')).toEqual([HOW_MANY]);
  resolver.next = UNSUPPORTED;
  return { h, resolver };
}

const LEFT_ALONE: readonly LeftAlone[] = [
  { place: 'nothing waiting', reach: () => staffed(), asked: 1 },
  ...BOTH.flatMap((waits): LeftAlone[] => [
    {
      place: `${waits.what}, on a call that has said that it still cannot tell whether the question was heard`,
      reach: async () => {
        let there = false;
        const place = await staffed({
          track: (scripted) => {
            const closed = createFailClosedPlaybackTracker();
            return {
              ...scripted,
              answer: (id) => (there ? closed : scripted).answer(id),
            };
          },
        });
        await waits.open(place.h);
        there = true;
        for (let yes = 0; yes < 3; yes += 1) await answer(place.h, 'Yes.');
        expect(pendingOf(place.h).gaveUp, 'the gate has given up').toBe(true);
        return place;
      },
      asked: 1,
    },
    {
      place: `${waits.what}, the last line said a question of the call`,
      reach: () => askedBack(waits),
      asked: 1,
    },
    {
      place: `${waits.what}, opened by key while speech is paused`,
      reach: async () => {
        const place = await staffed();
        if (waits === WITHDRAWAL) await sendRemoval(place.h);
        await pressKey(place.h, '*');
        await (waits === WITHDRAWAL ? offerWithdrawal(place.h) : draftRemoval(place.h));
        await hearToTheEnd(place.h);
        return place;
      },
      asked: 0,
    },
    {
      place: `${waits.what}, the gate not to be read as the words arrive`,
      reach: async () => {
        let fails = false;
        const resolver = scriptedResolver();
        const h = await staffedCall({
          flow: (deps) =>
            unreadableGate(
              createConversationFlow(deps, { ...conversationParts(deps), resolver }),
              () => fails,
            ),
        });
        await waits.open(h);
        await hearToTheEnd(h);
        resolver.next = UNSUPPORTED;
        fails = true;
        return { h, resolver };
      },
      asked: 1,
    },
  ]),
  {
    place: 'a request, the bill not to be checked',
    reach: async () => {
      const place = await staffed();
      await DRAFT.open(place.h);
      await hearToTheEnd(place.h);
      place.h.fakes.register.setAvailability('gap');
      return place;
    },
    asked: 1,
  },
  {
    place: 'the keypad menu',
    reach: async () => {
      const place = await staffed();
      await openMenu(place.h);
      return place;
    },
    asked: 0,
  },
  {
    place: 'the entry of a quantity',
    reach: async () => {
      const place = await staffed();
      await askQuantity(place.h);
      return place;
    },
    asked: 0,
  },
  {
    place: 'the welcome, before the link',
    reach: async () => {
      const resolver = scriptedResolver();
      const h = conversationHarness({ parts: (real) => ({ ...real, resolver }) });
      await h.settle();
      h.fresh();
      return { h, resolver };
    },
    asked: 0,
  },
  {
    place: 'words begun before the basket',
    reach: async () => {
      const resolver = scriptedResolver();
      const h = conversationHarness({
        start: 'linked',
        parts: (real) => ({ ...real, resolver }),
      });
      await h.settle();
      h.speak('right', false);
      h.press('2');
      await h.settle();
      h.fresh();
      return { h, resolver };
    },
    asked: 0,
  },
];

/** The words are said there; everything that can be told of what the call does with them. */
async function whatComesOf(
  { reach }: LeftAlone,
  words: string,
): Promise<{ readonly asked: number; readonly said: readonly string[]; readonly rest: unknown }> {
  const { h, resolver } = await reach();
  const before = resolver.calls();
  h.freshCalls();
  const told = h.reasons.length;
  const said = [...(await answer(h, words))];
  const calls = h.freshCalls();
  const asked = resolver.calls() - before;
  await h.settle(5_000);
  said.push(...h.fresh());
  const pending = h.callSession.gate.pending();
  return {
    asked,
    said,
    rest: {
      calls,
      reasons: h.reasons.slice(told),
      mode: h.inputMode(),
      paused: h.callSession.paused(),
      waits:
        pending === null
          ? null
          : { kind: pending.subject.kind, state: pending.state, gaveUp: pending.gaveUp },
      sent: h.trace.filter((entry) => entry.startsWith('facade request.')),
    },
  };
}

describe('[T06] where "okay" goes the way of any other sentence', () => {
  it.each(LEFT_ALONE)(
    '[T06][F05] $place: what comes of it is what comes of "Good morning."',
    async (place) => {
      const other = await whatComesOf(place, FOR_THE_MODEL);
      expect(other.asked, 'how often the resolver is asked').toBe(place.asked);
      for (const words of ['Okay.', 'Right.', 'All right, all right.']) {
        const own = await whatComesOf(place, words);
        expect(own, words).toEqual(other);
        expect(own.said, words).not.toContain(YES_OR_NO);
      }
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, read again since the call asked something back: the caller is asked for a yes or a no',
    async (waits) => {
      const { h, resolver } = await askedBack(waits);
      expect((await pressKey(h, '7')).at(-1)).toBe(waits.question);
      await hearToTheEnd(h);
      const before = resolver.calls();
      expect(await answer(h, 'Okay.')).toEqual([YES_OR_NO, waits.question]);
      expect(resolver.calls()).toBe(before);
      expect(acts(h, waits)).toBe(0);
    },
  );

  it('[T06][F05] a longer sentence, or two of the words, is left to the resolver while a request waits', async () => {
    for (const words of ['Okay then.', 'Um, okay.', 'Okay, sure.', "That's fine.", 'Sure thing.']) {
      const { h, resolver } = await staffed();
      await DRAFT.open(h);
      await hearToTheEnd(h);
      expect(await answer(h, words), words).toEqual([CANNOT_HELP, DRAFT.question]);
      expect(resolver.calls(), words).toBe(1);
      expect(acts(h, DRAFT)).toBe(0);
    }
  });

  it('[T06][F05] a line that the call has said by itself since it asked back: the words are about what waits', async () => {
    const { h, resolver } = await askedBack(DRAFT);
    // The register stops sending the bill, and then sends it again.
    h.fakes.register.setAvailability('stale');
    await h.settle(3_000);
    h.fakes.register.setAvailability(null);
    await h.settle();
    expect(h.fresh()).toEqual([
      'There is a connection problem. I cannot give current bill details right now.',
    ]);
    const before = resolver.calls();
    expect(await answer(h, 'Okay.')).toEqual([YES_OR_NO, DRAFT.question]);
    expect(resolver.calls()).toBe(before);
    expect(acts(h, DRAFT)).toBe(0);
  });
});
