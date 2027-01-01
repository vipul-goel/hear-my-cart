import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import {
  closeAllTestApps,
  createTestApp,
  type TestApp,
} from '../../../../../tests/support/harness.js';
import {
  SPEECH_PER_WORD_MS,
  WORDS_HANDED_OVER_MS,
  countSpokenWords,
} from '../../voice/session/call/certainly-after.js';
import {
  SCANNED_AFTER_MS,
  TOTAL_READ,
  shownAs,
  startTerminal,
} from './real-server/test-support.js';
import {
  MIN_QUIET_MS,
  PIPED_AFTER_MS,
  PIPED_AFTER_PER_WORD_MS,
  PIPED_MARGIN_MS,
  PIPED_SENTENCE_MS,
  QUIET_MARGIN_MS,
  QUIET_POLL_MS,
  pipedSpeechMs,
} from './run.js';
import { keyboardTerminal } from './terminal.js';
import { keyboard, startCaller, typedInput } from './test-support.js';

/*
 * What the terminal tells the server besides whole lines: that a sentence was begun, as the platform
 * tells it that a caller began to speak. From that the call knows whether the first words after a
 * link began after it (docs/FEATURES.md, section 8 "Before pairing"; docs/TEST_PLAN.md, T15). Here:
 * when a keyboard says so, when the terminal passes it on, and what becomes of the words on the real
 * server.
 */

afterEach(closeAllTestApps);

const BACKSPACE = '\u007f';
/** Four words. */
const QUESTION = 'how many instant coffees';

/** Lets the streams and the reader take what was written. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

describe('[T15] a keyboard tells that a sentence was begun', () => {
  async function atKeys() {
    const input = new PassThrough();
    const output = Object.assign(new PassThrough(), { columns: 200, isTTY: true });
    output.resume();
    const terminal = keyboardTerminal(input, output);
    let begun = 0;
    const forget = terminal.onTyping(() => {
      begun += 1;
    });
    const lines: string[] = [];
    void (async () => {
      for await (const line of terminal.lines) lines.push(line);
    })();
    await settle();
    return {
      terminal,
      lines,
      forget,
      /** Types this, and gives how often a sentence was told since the last time. */
      press: async (text: string): Promise<number> => {
        const before = begun;
        input.write(text);
        await settle();
        return begun - before;
      },
    };
  }

  it('[T15] once for a line, at its first character, and again for the next line', async () => {
    const { press, lines } = await atKeys();
    expect(await press('h')).toBe(1);
    expect(await press('ow many')).toBe(0);
    expect(await press('\r')).toBe(0);
    expect(await press('a')).toBe(1);
    expect(await press('nd now\r')).toBe(0);
    expect(await press('pasted whole\r'), 'a line that comes at once').toBe(1);
    expect(lines).toEqual(['how many', 'and now', 'pasted whole']);
  });

  it('[T15] not for a blank line, for keys or for a command, until the line becomes a sentence', async () => {
    const { press, lines } = await atKeys();
    expect(await press('\r')).toBe(0);
    expect(await press('  \r')).toBe(0);
    expect(await press('/1\r')).toBe(0);
    expect(await press(' /hangup')).toBe(0);
    expect(await press(BACKSPACE.repeat(' /hangup'.length))).toBe(0);
    expect(await press('  h')).toBe(1);
    expect(await press('i\r')).toBe(0);
    expect(lines).toEqual(['', '  ', '/1', '  hi']);
  });

  it('[T15] no more once nobody asks, or once the terminal is closed', async () => {
    const asked = await atKeys();
    asked.forget();
    expect(await asked.press('h')).toBe(0);
    const closed = await atKeys();
    closed.terminal.close();
    expect(await closed.press('h')).toBe(0);
  });
});

describe('[T15] the terminal tells the server that a sentence was begun', () => {
  const SPEECH = { type: 'speech', text: QUESTION } as const;
  const TYPING = { type: 'typing' } as const;

  it('[T15] a person’s, at once, and the sentence when it is entered', async () => {
    const person = keyboard();
    const { lines, onTyping } = person;
    const { scheduler, server } = await startCaller({ lines, onTyping, atKeyboard: true });
    const start = scheduler.now();
    person.begin();
    await scheduler.advanceByAsync(1_234);
    person.type(QUESTION);
    await scheduler.advanceByAsync(0);
    person.type('/1');
    await scheduler.advanceByAsync(0);
    expect(server.received()).toEqual([
      { at: start, message: TYPING },
      { at: start + 1_234, message: SPEECH },
      { at: start + 1_234, message: { type: 'keys', keys: ['1'] } },
    ]);
  });

  it('[T15] nothing is told once the agent has ended the call, or once the call is over', async () => {
    const person = keyboard();
    const { lines, onTyping } = person;
    const caller = await startCaller({ lines, onTyping, atKeyboard: true });
    caller.server.say('Goodbye.');
    caller.server.send({ type: 'end' });
    person.begin();
    expect(await caller.finish()).toBe(0);
    person.begin();
    expect(caller.server.messages()).not.toContainEqual(TYPING);
  });

  it.each([
    ['the default guard window', 300, {}],
    ['a longer guard window', 2_000, { CONSENT_GUARD_MS: '2000' }],
  ])(
    '[T15] a piped sentence’s, once the call is quiet, and the sentence when a person could have said it, with %s; none for keys, which keep their pace',
    async (_name, guardMs, env) => {
      const { lines } = typedInput([QUESTION, '/1', '/2']);
      const { server, finish } = await startCaller({
        env,
        lines,
        atKeyboard: false,
        sentenceTakesMs: PIPED_SENTENCE_MS,
        answer: (message, answering) => {
          if (message.type !== 'typing' && message.type !== 'shown') answering.say('Yes.');
        },
      });
      server.say('Hello.');
      expect(await finish()).toBe(0);
      const told = server.received();
      expect(told.map(({ message }) => message)).toEqual([
        { type: 'shown', line: 1 },
        TYPING,
        SPEECH,
        { type: 'shown', line: 2 },
        { type: 'keys', keys: ['1'] },
        { type: 'shown', line: 3 },
        { type: 'keys', keys: ['2'] },
        { type: 'shown', line: 4 },
      ]);
      const at = told.map((entry) => entry.at);
      const after = (later: number, earlier: number): number =>
        (at[later] ?? 0) - (at[earlier] ?? 0);
      const quietMs = Math.max(MIN_QUIET_MS, guardMs + QUIET_MARGIN_MS);
      for (const wait of [after(1, 0), after(6, 5)]) {
        expect(wait).toBeGreaterThanOrEqual(quietMs);
        expect(wait).toBeLessThanOrEqual(quietMs + QUIET_POLL_MS);
      }
      // Four words: 2.52 seconds, 600 ms for each of them, the guard window and the margin.
      expect(after(2, 0)).toBe(guardMs + 2_520 + 4 * 600 + 200);
    },
  );

  it('[T15] a piped sentence takes as long as the server’s own rule asks for, by the same count of words, and a margin more', () => {
    expect(PIPED_AFTER_MS).toBe(WORDS_HANDED_OVER_MS);
    expect(PIPED_AFTER_PER_WORD_MS).toBe(SPEECH_PER_WORD_MS);
    expect(PIPED_MARGIN_MS).toBeGreaterThan(0);
    for (const words of [
      '',
      '...',
      'yes',
      'Yes, please.',
      QUESTION,
      "I'm finished",
      'I’m finished',
      'my code is 482156',
      '4 8 2 - 1 5 6',
      '2.5 kg at ₹1,140',
      '100% of it',
      'TEA & coffee',
      'co-op',
      'चाय कितनी है',
    ]) {
      expect(pipedSpeechMs(words), words).toBe(
        WORDS_HANDED_OVER_MS + SPEECH_PER_WORD_MS * countSpokenWords(words),
      );
    }
  });

  it('[T15] a piped sentence that comes long after everything before it is entered a moment after its beginning was told', async () => {
    const slow = keyboard();
    const { server, scheduler } = await startCaller({
      lines: slow.lines,
      atKeyboard: false,
      sentenceTakesMs: PIPED_SENTENCE_MS,
    });
    server.say('Hello.');
    await scheduler.advanceByAsync(20_000);
    const start = scheduler.now();
    slow.type(QUESTION);
    await scheduler.advanceByAsync(1_000);
    expect(PIPED_SENTENCE_MS).toBe(100);
    expect(server.received().slice(1)).toEqual([
      { at: start, message: TYPING },
      { at: start + PIPED_SENTENCE_MS, message: SPEECH },
    ]);
  });

  it('[T15] a call that ends between the two leaves no timer, and the sentence is not sent', async () => {
    const { lines } = typedInput([QUESTION]);
    const caller = await startCaller({
      lines,
      atKeyboard: false,
      sentenceTakesMs: PIPED_SENTENCE_MS,
      answer: (message, server) => {
        if (message.type === 'typing') server.close('ended');
      },
    });
    caller.server.say('Hello.');
    expect(await caller.finish()).toBe(0);
    expect(caller.server.messages()).toContainEqual(TYPING);
    expect(caller.server.messages()).not.toContainEqual(SPEECH);
    expect(caller.scheduler.pendingCount()).toBe(0);
  });

  it('[T15] without either, only whole lines are sent', async () => {
    const { lines } = typedInput([QUESTION]);
    const { server, finish } = await startCaller({ lines, atKeyboard: false });
    server.say('Hello.');
    expect(await finish()).toBe(0);
    expect(server.messages()).toContainEqual(SPEECH);
    expect(server.messages()).not.toContainEqual(TYPING);
  });
});

describe('[T15] the first sentence typed after the demo starts, on the real server', () => {
  const SAY_AGAIN = shownAs('I did not catch that.', 'Please say it again.');
  /** The answers to the question, by how much coffee the simulated cashier has scanned by then. */
  const NO_COFFEE = shownAs(
    'Instant coffee is not on your bill.',
    'The store has it in a 200 g packet, at two hundred forty rupees for one packet.',
  );
  const ONE_COFFEE = shownAs('Instant coffee.', 'One packet is on the register.');
  const TWO_COFFEES = shownAs('Instant coffee.', 'Two packets are on the register.');

  const linesWith = (server: TestApp, message: string): number =>
    server.capture.records().filter(({ msg }) => msg === message).length;

  interface Started {
    readonly server: TestApp;
    begin(): void;
    /**
     * Enters the sentence, waits for this line, and gives how often the person was asked to say it
     * again and how often the question was answered, whatever was on the bill.
     */
    enter(answer: readonly string[]): Promise<{ readonly again: number; readonly used: number }>;
    pass(ms: number): Promise<void>;
    /** Lets the cashier scan whatever is still to come, and the call read it, with nothing typed. */
    untilScanned(): Promise<void>;
  }

  /** A person whose 1 started the demo this moment, having typed a little before it or not. */
  async function started(typedBefore = false): Promise<Started> {
    const server = await createTestApp();
    const person = keyboard();
    const { lines, onTyping } = person;
    const terminal = await startTerminal(server, { lines, onTyping, atKeyboard: true });
    await terminal.until(
      () => terminal.spoken().some((line) => line.endsWith('say code.')),
      'the welcome',
    );
    if (typedBefore) {
      person.begin();
      await terminal.pass(2_000);
    }
    person.type('/1');
    await terminal.settle();
    const shown = (answer: readonly string[]): number =>
      terminal.spoken().filter((line) => line === answer.at(-1)).length;
    return {
      server,
      begin: () => {
        person.begin();
      },
      pass: (ms) => terminal.pass(ms),
      async untilScanned() {
        await terminal.pass(SCANNED_AFTER_MS);
        expect(terminal.spoken().join('\n'), 'the total of the whole bill').toContain(
          TOTAL_READ.join('\n'),
        );
      },
      async enter(answer) {
        const before = shown(answer);
        person.type(QUESTION);
        await terminal.until(() => shown(answer) > before, `"${answer.at(-1) ?? ''}"`);
        // Whatever else there is to say has had its time.
        await terminal.pass(3_000);
        const answers = [NO_COFFEE, ONE_COFFEE, TWO_COFFEES].map(shown);
        return { again: shown(SAY_AGAIN), used: answers.reduce((sum, count) => sum + count, 0) };
      },
    };
  }

  it('[T15] begun before the demo, or in the first 300 ms of it: the person is asked once to say it again, the model is not asked, and the same sentence is then answered', async () => {
    for (const begunAfterMs of [null, 0, 299]) {
      const call = await started(begunAfterMs === null);
      await call.pass(begunAfterMs ?? 1_000);
      call.begin();
      // Late enough that the sentence after this one is new, however soon it comes.
      await call.pass(2_520);
      expect(await call.enter(SAY_AGAIN), String(begunAfterMs)).toEqual({ again: 1, used: 0 });
      expect(linesWith(call.server, 'intent proposal')).toBe(0);
      expect(linesWith(call.server, 'words begun before the basket were not used')).toBe(1);
      await call.untilScanned();
      expect(await call.enter(TWO_COFFEES)).toEqual({ again: 1, used: 1 });
    }
  });

  /** Four words are used when they are entered this long after the demo started, or later. */
  const CERTAIN_MS = 4_920;

  it('[T15] begun 300 ms into the demo or later, at least 50 ms before it is entered, and entered once 2.52 seconds and 600 ms for each word have passed: answered at once', async () => {
    // The answer is that of the bill as it stands: nothing is scanned while the sentence is typed.
    for (const [begunAfterMs, answer] of [
      [300, NO_COFFEE],
      [CERTAIN_MS - 50, ONE_COFFEE],
    ] as const) {
      const call = await started();
      await call.pass(begunAfterMs);
      call.begin();
      await call.pass(CERTAIN_MS - begunAfterMs);
      expect(await call.enter(answer), String(begunAfterMs)).toEqual({ again: 0, used: 1 });
    }
  });

  it('[T15] entered sooner than that, though begun in time: the person is asked once to say it again', async () => {
    const call = await started();
    await call.pass(300);
    call.begin();
    await call.pass(CERTAIN_MS - 1 - 300);
    expect(await call.enter(SAY_AGAIN)).toEqual({ again: 1, used: 0 });
    await call.untilScanned();
    expect(await call.enter(TWO_COFFEES)).toEqual({ again: 1, used: 1 });
  });

  it('[T15] pasted, so that its start comes with it: never used, however late it is; the person is asked once to say it again', async () => {
    for (const ms of [4_399, 4_400, CERTAIN_MS, 30_000]) {
      const call = await started();
      await call.pass(ms);
      call.begin();
      expect(await call.enter(SAY_AGAIN), String(ms)).toEqual({ again: 1, used: 0 });
      await call.untilScanned();
      expect(await call.enter(TWO_COFFEES), String(ms)).toEqual({ again: 1, used: 1 });
    }
  });
});
