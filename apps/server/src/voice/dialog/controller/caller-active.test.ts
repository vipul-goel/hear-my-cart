import { describe, expect, it } from 'vitest';

import type { OutcomeWords } from '../outcomes/types.js';
import type { SoloCall, SoloDialog } from '../solo/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import {
  WELCOME_TO_GOODBYE_MS,
  conversationHarness,
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';

/*
 * The conversation tells the solo dialog of a call when it hears only the bare fact that the caller
 * is active: a partial prompt, a prompt dropped while speech is paused, an `interrupt` message, a
 * digit of an entry that is not complete, and a `clientSpeaking` event. These tests show that the
 * dialog is told once, and in time for a countdown of its own to be cancelled, which is what it
 * needs for the closing quiet of a solo demo (docs/FEATURES.md, F06, criterion 25).
 *
 * The countdown here is not the call's own. The solo dialog of these tests is a stand-in that counts
 * ten seconds of quiet after the review total, and ends the call when nothing cancels: the controls
 * show that for each of the calls that the inputs are tried on. What the session tells the
 * conversation, and when, is tested with the session (`session/call/caller-active.test.ts`).
 */

const QUIET = 10_000;
const CLOSING = 'The closing words of the solo dialog.';

/** What the caller says in these tests. No log line and no message may hold a word of it. */
const WORDS = 'marmalade and gherkins';
const WORD = /marmalade|gherkins/i;

/* ------------------------------------------------------------------------------------------ *
 * The stand-in
 * ------------------------------------------------------------------------------------------ */

interface StandIn {
  readonly dialog: SoloDialog;
  /** Every call into the dialog, oldest first. */
  readonly calls: readonly string[];
  /** The calls since the previous `fresh`. */
  fresh(): string[];
  call(): SoloCall;
}

/** A dialog that writes down each call into it, then does what the test gives for that method. */
function listening(does: Partial<SoloDialog> = {}): StandIn {
  const calls: string[] = [];
  let given: SoloCall | null = null;
  let seen = 0;
  return {
    dialog: {
      started(call) {
        calls.push('started');
        given = call;
        does.started?.(call);
      },
      heard(announcement) {
        calls.push(`heard ${announcement.kind}`);
        does.heard?.(announcement);
      },
      input() {
        calls.push('input');
        does.input?.();
      },
      stop() {
        calls.push('stop');
        does.stop?.();
      },
      // Not written down: the countdown of these tests starts as the review total is announced.
      reviewTotalSaid: (): void => undefined,
    },
    calls,
    fresh() {
      const recent = calls.slice(seen);
      seen = calls.length;
      return recent;
    },
    call() {
      if (given === null) throw new Error('expected the solo dialog started');
      return given;
    },
  };
}

/** The harness's options for a conversation with this solo dialog, its other modules traced. */
function withSolo(solo: StandIn): Pick<ConversationHarnessOptions, 'parts'> {
  return { parts: (real) => ({ ...real, solo: solo.dialog }) };
}

interface Call {
  readonly h: ConversationHarness;
  readonly solo: StandIn;
}

/** A solo demo whose dialog only listens. */
async function listeningCall(does: Partial<SoloDialog> = {}): Promise<Call> {
  const solo = listening(does);
  const h = await soloCall(withSolo(solo));
  solo.fresh();
  return { h, solo };
}

/**
 * A solo demo whose dialog is the stand-in countdown: a timer from the review total, which waits on
 * until the lines said have been spoken and the quiet after them is over, then says the closing
 * words and ends the call. Anything the caller does cancels it.
 */
async function quietCall(): Promise<Call> {
  let timer: { cancel(): void } | null = null;
  const closing: OutcomeWords = {
    lines: [{ priority: 'answer', render: () => CLOSING }],
    then: 'end',
  };
  const wait = (ms: number): void => {
    timer = c.h.scheduler.schedule(ms, () => {
      timer = null;
      const left = c.solo.call().spokenBy() + QUIET - c.h.scheduler.now();
      if (left > 0) wait(left);
      else c.solo.call().say(closing);
    });
  };
  const cancel = (): void => {
    timer?.cancel();
    timer = null;
  };
  const c = await listeningCall({
    heard: ({ kind }) => {
      if (kind !== 'basketReady') return;
      cancel();
      wait(QUIET);
    },
    input: cancel,
    stop: cancel,
  });
  return c;
}

/* ------------------------------------------------------------------------------------------ *
 * Steps
 * ------------------------------------------------------------------------------------------ */

/** A platform event by its name, as the call's socket would hand it over. */
function platformEvent(h: ConversationHarness, name: string, value: unknown = 'on'): void {
  const message = relayMessages.parseInbound(JSON.stringify({ type: 'info', name, value }));
  if (message.type !== 'info') throw new Error('expected an info message');
  h.callSession.onMessage(message);
}

function announceReady(h: ConversationHarness): void {
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
}

/** The checkout is marked ready, with no key of the caller. */
function markReady(h: ConversationHarness): void {
  h.fakes.register.setState('READY');
  announceReady(h);
}

async function pauseSpeech(h: ConversationHarness): Promise<void> {
  h.press('*');
  await h.settle(2_000);
  expect(h.callSession.paused()).toBe(true);
}

/** The review total, asked for with 8. */
const pressEight = (h: ConversationHarness): void => {
  h.press('8');
};

/** How a call comes to its review total. */
interface Setting {
  readonly name: string;
  /** Before the review total. */
  readonly first: (h: ConversationHarness) => Promise<void>;
  readonly total: (h: ConversationHarness) => void;
}

const PLAIN: Setting = {
  name: 'with speech on',
  first: () => Promise.resolve(),
  total: pressEight,
};
const PAUSED: Setting = { name: 'with speech paused', first: pauseSpeech, total: pressEight };
/** A quantity entry reached before the review total, which the register announces by itself. */
const ENTRY: Setting = {
  name: 'in a quantity entry',
  first: async (h) => {
    h.press('#11');
    await h.settle(2_000);
    expect(h.inputMode()).toBe('quantityDigits');
  },
  total: markReady,
};
const ENTRY_STARTED: Setting = {
  name: 'in a quantity entry with a digit',
  first: async (h) => {
    await ENTRY.first(h);
    h.press('1');
  },
  total: markReady,
};

/** Brings the call to its review total and returns when the stand-in countdown will run out. */
async function toTheQuiet({ h, solo }: Call, { first, total }: Setting): Promise<number> {
  await first(h);
  solo.fresh();
  total(h);
  await h.settle();
  expect(solo.fresh().at(-1), 'the review total was told').toBe('heard basketReady');
  expect(h.fresh().at(-1), 'the review total was said').toContain('marked ready for checkout');
  const over = solo.call().spokenBy() + QUIET;
  expect(over).toBeGreaterThan(h.scheduler.now() + QUIET);
  return over;
}

async function until(h: ConversationHarness, time: number): Promise<void> {
  await h.settle(time - h.scheduler.now());
}

const ended = (h: ConversationHarness): boolean => h.types().includes('end');

/** The log, without the time the logger puts on each line. */
function logged(h: ConversationHarness): Record<string, unknown>[] {
  return h.capture
    .records()
    .map((record) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== 'time')));
}

/** Fails if a word the caller said is in a log line, in what was sent or in what the flow got. */
function expectNoWord(h: ConversationHarness): void {
  expect(h.capture.lines.join('\n')).not.toMatch(WORD);
  expect(h.said().join('\n')).not.toMatch(WORD);
  expect(h.turns.map(({ text }) => text).join('\n')).not.toMatch(WORD);
}

/* ------------------------------------------------------------------------------------------ *
 * The stand-in countdown
 * ------------------------------------------------------------------------------------------ */

interface Cancelling {
  readonly name: string;
  readonly setting: Setting;
  readonly happens: (h: ConversationHarness) => void;
}

const CANCELLING: readonly Cancelling[] = [
  { name: 'a partial prompt', setting: PLAIN, happens: (h) => h.speak(WORDS, false) },
  {
    name: 'a partial prompt while paused',
    setting: PAUSED,
    happens: (h) => h.speak(WORDS, false),
  },
  { name: 'a final prompt while paused', setting: PAUSED, happens: (h) => h.speak(WORDS) },
  { name: 'an interrupt message', setting: PLAIN, happens: (h) => h.interrupt() },
  { name: 'an interrupt message while paused', setting: PAUSED, happens: (h) => h.interrupt() },
  {
    name: 'a digit of an incomplete quantity',
    setting: ENTRY,
    happens: (h) => h.press('1'),
  },
  {
    name: 'star that clears a quantity entry',
    setting: ENTRY_STARTED,
    happens: (h) => h.press('*'),
  },
  {
    name: 'a clientSpeaking event',
    setting: PLAIN,
    happens: (h) => platformEvent(h, 'clientSpeaking'),
  },
  {
    name: 'a clientSpeaking event, value off',
    setting: PLAIN,
    happens: (h) => platformEvent(h, 'clientSpeaking', 'off'),
  },
  {
    name: 'a clientSpeaking event while paused',
    setting: PAUSED,
    happens: (h) => platformEvent(h, 'clientSpeaking'),
  },
];

describe('[F06] the solo dialog is told that the caller is active in time to cancel a stand-in countdown', () => {
  it.each([PLAIN, PAUSED, ENTRY, ENTRY_STARTED])(
    '[F06] control, $name and without any input: the stand-in countdown runs out and ends the call, and not 1 ms early',
    async (setting) => {
      const c = await quietCall();
      const { h } = c;
      const over = await toTheQuiet(c, setting);
      await until(h, over - 1);
      expect(h.fresh()).toEqual([]);
      expect(ended(h)).toBe(false);
      await h.settle(1);
      expect(h.fresh()).toEqual([CLOSING]);
      expect(h.types().at(-1)).toBe('end');
    },
  );

  it.each(CANCELLING)(
    '[F06] $name, early in the stand-in countdown and in its last millisecond: the solo dialog is told once, in time to cancel it, and the call does not end however long the silence after it',
    async ({ setting, happens }) => {
      for (const left of [QUIET - 1, 1]) {
        const c = await quietCall();
        const { h, solo } = c;
        const over = await toTheQuiet(c, setting);
        await until(h, over - left);
        solo.fresh();
        happens(h);
        expect(solo.fresh(), `with ${left} ms left`).toEqual(['input']);
        await h.settle(3_600_000);
        expect(ended(h), `with ${left} ms left`).toBe(false);
        expect(h.said()).not.toContain(CLOSING);
        expect(h.callSession.ended).toBe(false);
        expect(solo.fresh(), 'nothing more is told').toEqual([]);
        expectNoWord(h);
      }
    },
  );

  it.each(CANCELLING)(
    '[F06] after $name the solo dialog is still told of the review total: a stand-in countdown started again by it runs out and ends the call',
    async ({ setting, happens }) => {
      const c = await quietCall();
      const { h, solo } = c;
      const over = await toTheQuiet(c, setting);
      await until(h, over - 1_000);
      happens(h);
      await h.settle(60_000);
      h.fresh();
      solo.fresh();
      announceReady(h);
      await h.settle();
      expect(solo.fresh()).toEqual(['heard basketReady']);
      const again = solo.call().spokenBy() + QUIET;
      await until(h, again - 1);
      expect(ended(h)).toBe(false);
      await h.settle(1);
      expect(h.said().at(-1)).toBe(CLOSING);
      expect(h.types().at(-1)).toBe('end');
    },
  );

  it('[F06] control, an agentSpeaking event: the solo dialog is told nothing, so the stand-in countdown runs out and ends the call', async () => {
    const c = await quietCall();
    const { h, solo } = c;
    const over = await toTheQuiet(c, PLAIN);
    await until(h, over - 1);
    platformEvent(h, 'agentSpeaking', 'off');
    expect(solo.fresh()).toEqual([]);
    await h.settle(1);
    expect(h.said().at(-1)).toBe(CLOSING);
    expect(h.types().at(-1)).toBe('end');
  });

  it('[F06] before any review total: each input is told once, no stand-in countdown starts, and the call does not end', async () => {
    for (const { name, setting, happens } of CANCELLING) {
      const c = await quietCall();
      const { h, solo } = c;
      await setting.first(h);
      solo.fresh();
      happens(h);
      expect(solo.fresh(), name).toEqual(['input']);
      await h.settle(600_000);
      expect(ended(h), name).toBe(false);
      expect(h.said(), name).not.toContain(CLOSING);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Nothing else comes of it
 * ------------------------------------------------------------------------------------------ */

describe('[F06] what else comes of the fact that the caller is active: nothing', () => {
  it.each(CANCELLING)(
    '[F06] $name, in a solo demo whose dialog only listens: no dialog of the call is asked, nothing is queued or said, no request goes to the language model, and nothing is logged',
    async ({ setting, happens }) => {
      const { h, solo } = await listeningCall();
      await setting.first(h);
      await h.settle(60_000);
      h.fresh();
      h.freshCalls();
      solo.fresh();
      const queued = h.queued.length;
      const sent = h.types().length;
      const lines = logged(h).length;
      const mode = h.inputMode();
      const paused = h.callSession.paused();
      happens(h);
      await h.settle(60_000);
      expect(solo.fresh()).toEqual(['input']);
      expect(h.freshCalls()).toEqual([]);
      expect(h.queued).toHaveLength(queued);
      expect(h.types()).toHaveLength(sent);
      expect(logged(h)).toHaveLength(lines);
      expect(h.intents.calls).toBe(0);
      expect(h.turns).toEqual([]);
      expect(h.inputMode()).toBe(mode);
      expect(h.callSession.paused()).toBe(paused);
      expectNoWord(h);
    },
  );

  it('[F06] what the conversation hears of already is told once and not twice: a key, a key the gate takes, a completed entry and a turn of speech', async () => {
    const { h, solo } = await listeningCall();
    h.press('3');
    expect(solo.fresh(), 'a key').toEqual(['input']);
    h.speak('What is my total?');
    expect(solo.fresh(), 'a turn of speech').toEqual(['input']);
    await h.settle(5_000);
    h.press('#11');
    expect(solo.fresh()).toEqual(['input', 'input', 'input']);
    h.press('12*1');
    expect(solo.fresh(), 'three digits and star').toEqual(['input', 'input', 'input', 'input']);
    h.press('#');
    expect(solo.fresh(), 'the entry complete').toEqual(['input']);
    await h.settle();
    h.press('5');
    expect(solo.fresh(), 'a key the gate takes').toEqual(['input']);
  });

  it('[F06] a solo dialog that throws at it: one failed step is logged with fixed words, and the call goes on', async () => {
    const { h, solo } = await listeningCall({
      input: () => {
        throw new Error(`could not act on ${WORDS}`);
      },
    });
    h.speak(WORDS, false);
    expect(solo.fresh()).toEqual(['input']);
    const failed = logged(h).filter(({ event }) =>
      ['conversationFailed', 'flowFailed'].includes(String(event)),
    );
    expect(failed).toEqual([
      expect.objectContaining({ event: 'conversationFailed', step: 'solo' }),
    ]);
    expectNoWord(h);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual(['Your current total is one thousand one hundred forty rupees.']);
  });
});

describe('[F06][T15] a paused call says and understands nothing more than before', () => {
  /**
   * A paused solo call with its keys, its review total, a change at the register and the end of the
   * pause. `said` runs between them.
   */
  async function pausedCall(said: (h: ConversationHarness) => void): Promise<Call> {
    const c = await listeningCall();
    const { h } = c;
    await pauseSpeech(h);
    for (const key of ['3', '4', '6', '8', '7']) {
      said(h);
      h.press(key);
      said(h);
      await h.settle(1_000);
      said(h);
      await h.settle(4_000);
    }
    h.fakes.register.scan('BRD');
    said(h);
    await h.settle(10_000);
    h.press('*');
    await h.settle(10_000);
    expect(h.callSession.paused()).toBe(false);
    h.press('3');
    await h.settle(60_000);
    return c;
  }

  const SAID: readonly { name: string; say: (h: ConversationHarness) => void }[] = [
    { name: 'partial prompts', say: (h) => h.speak(WORDS, false) },
    { name: 'final prompts', say: (h) => h.speak(WORDS) },
    { name: 'final prompts that ask for the total', say: (h) => h.speak('What is my total?') },
    { name: 'clientSpeaking events', say: (h) => platformEvent(h, 'clientSpeaking', WORDS) },
  ];

  it.each(SAID)(
    '[F06][T15] with $name all through it: the same lines, messages and log as the same call without them, no request to the language model, and the words nowhere',
    async ({ say }) => {
      const without = await pausedCall(() => undefined);
      const spoken = await pausedCall(say);
      expect(without.h.said().length).toBeGreaterThan(5);
      expect(spoken.h.said()).toEqual(without.h.said());
      expect(spoken.h.types()).toEqual(without.h.types());
      expect(spoken.h.queued.map(({ priority }) => priority)).toEqual(
        without.h.queued.map(({ priority }) => priority),
      );
      expect(logged(spoken.h)).toEqual(logged(without.h));
      expect(spoken.h.trace).toEqual(without.h.trace);
      expect(spoken.h.intents.calls).toBe(0);
      expect(spoken.h.turns).toEqual([]);
      expectNoWord(spoken.h);
      // Three for each of the five keys, and one after the change at the register.
      const told = (c: Call): number => c.solo.calls.filter((call) => call === 'input').length;
      expect(told(spoken) - told(without)).toBe(16);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The calls that tell nothing
 * ------------------------------------------------------------------------------------------ */

/** Every input that tells the fact, speech paused and not. The call takes no digit entry here. */
function everyInput(h: ConversationHarness): void {
  for (const paused of [false, true]) {
    h.callSession.setPaused(paused);
    h.speak(WORDS, false);
    if (paused) h.speak(WORDS);
    h.interrupt();
    platformEvent(h, 'clientSpeaking');
  }
  h.callSession.setPaused(false);
}

/** The fact handed to the flow itself, where the session would no longer tell it. */
function tellTheFlow(h: ConversationHarness): void {
  expect('callerActive' in h.flow, 'the flow takes the fact').toBe(true);
  h.flow.callerActive?.(h.view());
}

describe('[F06][T02] a call that is not in its solo demo tells the solo dialog nothing of it', () => {
  it('[F06][T02] a staffed call linked to its lane, also with digits of a quantity entry', async () => {
    const solo = listening();
    const h = await staffedCall(withSolo(solo));
    everyInput(h);
    tellTheFlow(h);
    await h.settle(10_000);
    h.press('#11');
    expect(h.inputMode()).toBe('quantityDigits');
    h.press('12*1');
    everyInput(h);
    await h.settle(60_000);
    expect(solo.calls).toEqual([]);
    expect(ended(h)).toBe(false);
  });

  it('[F06][T02] a staffed call not linked yet, with digits of a code that is not complete', async () => {
    const solo = listening();
    const h = conversationHarness(withSolo(solo));
    await h.settle();
    h.press('2');
    await h.settle();
    expect(h.inputMode()).toBe('codeDigits');
    h.press('12*34');
    everyInput(h);
    tellTheFlow(h);
    await h.settle(5_000);
    expect(solo.calls).toEqual([]);
  });

  it('[F06] a call still at the welcome: the inputs are not told, start no demo, and during the welcome’s own speech do not put off the goodbye; the welcome menu alone is told of each', async () => {
    const run = async (said: (h: ConversationHarness) => void): Promise<ConversationHarness> => {
      const solo = listening();
      const h = conversationHarness(withSolo(solo));
      await h.settle(1_000);
      said(h);
      await h.settle(WELCOME_TO_GOODBYE_MS - 1_000 - 1);
      expect(ended(h), 'just before the goodbye').toBe(false);
      await h.settle(1);
      expect(ended(h), 'the goodbye').toBe(true);
      expect(solo.calls).toEqual([]);
      return h;
    };
    const quiet = await run(() => undefined);
    const spoken = await run((h) => {
      h.speak(WORDS, false);
      platformEvent(h, 'clientSpeaking');
      tellTheFlow(h);
    });
    expect(spoken.said()).toEqual(quiet.said());
    const told = ['welcome.callerActive', '/welcome.callerActive'];
    expect(spoken.trace).toEqual([...quiet.trace, ...told, ...told, ...told]);

    const solo = listening();
    const all = conversationHarness(withSolo(solo));
    await all.settle();
    everyInput(all);
    await all.settle(5_000);
    expect(solo.calls, 'every input').toEqual([]);
  });

  it('[F06] a solo call whose basket is gone: nothing after stop', async () => {
    const { h, solo } = await listeningCall();
    everyInput(h);
    // A partial prompt, an interrupt and an event with speech on; the same and a final prompt paused.
    expect(solo.fresh()).toEqual(Array.from({ length: 7 }, () => 'input'));
    h.fakes.pairing.deliver({ kind: 'link', link: null });
    expect(solo.fresh()).toEqual(['stop']);
    everyInput(h);
    tellTheFlow(h);
    await h.settle(60_000);
    expect(solo.fresh()).toEqual([]);
  });

  it('[F06] a solo call that is over: nothing after stop', async () => {
    const { h, solo } = await listeningCall();
    h.hangUp();
    expect(solo.fresh()).toEqual(['stop']);
    everyInput(h);
    // Also when it reaches the flow itself.
    tellTheFlow(h);
    await h.settle(60_000);
    expect(solo.fresh()).toEqual([]);
  });
});
