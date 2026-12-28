import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import {
  closeAllTestApps,
  createTestApp,
  type TestApp,
} from '../../../../../tests/support/harness.js';
import { shownAs, startTerminal } from './real-server/test-support.js';
import { PIPED_SENTENCE_MS } from './run.js';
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

  it('[T15] a piped sentence’s, this long before it, and none for keys', async () => {
    expect(PIPED_SENTENCE_MS).toBe(100);
    const { lines } = typedInput([QUESTION, '/1']);
    const { server, finish } = await startCaller({
      lines,
      atKeyboard: false,
      sentenceTakesMs: PIPED_SENTENCE_MS,
      answer: (message, answering) => {
        if (message.type !== 'typing' && message.type !== 'shown') answering.say('Yes.');
      },
    });
    server.say('Hello.');
    expect(await finish()).toBe(0);
    const told = server.received().filter(({ message }) => message.type !== 'shown');
    expect(told.map(({ message }) => message)).toEqual([
      TYPING,
      SPEECH,
      { type: 'keys', keys: ['1'] },
    ]);
    expect((told[1]?.at ?? 0) - (told[0]?.at ?? 0)).toBe(PIPED_SENTENCE_MS);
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
  const TWO_COFFEES = shownAs('Instant coffee.', 'Two packets are on the register.');

  const linesWith = (server: TestApp, message: string): number =>
    server.capture.records().filter(({ msg }) => msg === message).length;

  interface Started {
    readonly server: TestApp;
    begin(): void;
    /** Enters the sentence, waits for this answer, and gives how often each answer was shown. */
    enter(answer: readonly string[]): Promise<{ readonly again: number; readonly used: number }>;
    pass(ms: number): Promise<void>;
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
      async enter(answer) {
        const before = shown(answer);
        person.type(QUESTION);
        await terminal.until(() => shown(answer) > before, `"${answer.at(-1) ?? ''}"`);
        // Whatever else there is to say has had its time.
        await terminal.pass(3_000);
        return { again: shown(SAY_AGAIN), used: shown(TWO_COFFEES) };
      },
    };
  }

  it('[T15] begun before the demo, or in the first 300 ms of it: the person is asked once to say it again, the model is not asked, and the same sentence is then answered', async () => {
    for (const begunAfterMs of [null, 0, 299]) {
      const call = await started(begunAfterMs === null);
      await call.pass(begunAfterMs ?? 1_000);
      call.begin();
      await call.pass(2_000);
      expect(await call.enter(SAY_AGAIN), String(begunAfterMs)).toEqual({ again: 1, used: 0 });
      expect(linesWith(call.server, 'intent proposal')).toBe(0);
      expect(linesWith(call.server, 'words begun before the basket were not used')).toBe(1);
      expect(await call.enter(TWO_COFFEES)).toEqual({ again: 1, used: 1 });
    }
  });

  it('[T15] begun 300 ms into the demo or later, and at least 50 ms before it is entered: answered at once', async () => {
    const call = await started();
    await call.pass(300);
    call.begin();
    await call.pass(50);
    expect(await call.enter(TWO_COFFEES)).toEqual({ again: 0, used: 1 });
  });

  it('[T15] pasted, so that its start comes with it: used only once 2 seconds and 600 ms for each word have passed', async () => {
    const soon = await started();
    await soon.pass(4_399);
    soon.begin();
    expect(await soon.enter(SAY_AGAIN)).toEqual({ again: 1, used: 0 });

    const late = await started();
    await late.pass(4_400);
    late.begin();
    expect(await late.enter(TWO_COFFEES)).toEqual({ again: 0, used: 1 });
  });
});
