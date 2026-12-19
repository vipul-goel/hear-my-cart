import { describe, expect, it } from 'vitest';

import {
  MAX_TYPED_KEYS,
  MAX_TYPED_SENTENCE_LENGTH,
  type TerminalMessage,
  type TypedCallClose,
} from '../typed-call/protocol.js';
import { HANG_UP_COMMAND, INPUT_SCHEME } from './input.js';
import { MOCK_CALL_LABEL } from './label.js';
import { MORE_MARK } from './pace.js';
import {
  ANSWER_GRACE_MS,
  MIN_QUIET_MS,
  NOT_FINISHED_NOTE,
  PRODUCTION_REFUSAL,
  QUIET_MARGIN_MS,
  QUIET_POLL_MS,
  bannerLines,
  dialFailureLine,
} from './run.js';
import {
  START_MS,
  agentLine as agent,
  keyboard,
  labelled,
  productionEnv,
  startCaller,
  textCapture,
  typedInput,
  type CallerOptions,
  type ServerInMemory,
} from './test-support.js';

/*
 * The typed caller on a fake clock, against a server in memory that says what each test tells it
 * to. connection.test.ts runs the same code over a real socket.
 */

/** The configured defaults. */
const DEFAULT_PORT = 3000;
const MODEL_TIMEOUT_MS = 3_000;

/** Two sentences: 800 ms and 480 ms at reading pace. */
const GREETING = 'Welcome to this simulated store. Press a key.';
const GREETING_MS = 1_280;
const GREETING_SHOWN = [
  agent(`Welcome to this simulated store.${MORE_MARK}`),
  agent('Press a key.'),
];

function expectAllLabelled(lines: readonly string[]): void {
  for (const line of lines) expect(line.startsWith(MOCK_CALL_LABEL)).toBe(true);
}

/** A person at a keyboard, with the greeting already shown to its end. */
async function greeted(options: Partial<CallerOptions> = {}) {
  const typing = keyboard();
  const caller = await startCaller({ lines: typing.lines, atKeyboard: true, ...options });
  caller.server.say(GREETING);
  await caller.scheduler.advanceByAsync(GREETING_MS);
  const before = caller.out.lines().length;
  return {
    ...caller,
    typing,
    /** Types a line and lets it reach the call, with no time passing. */
    type: async (line: string): Promise<void> => {
      typing.type(line);
      await caller.scheduler.advanceByAsync(0);
    },
    /** What was printed since the greeting. */
    since: (): string[] => caller.out.lines().slice(before),
  };
}

/** Piped lines, with a server that greets and answers each message as `answer` says. */
async function piped(
  typed: readonly string[],
  answer: (message: TerminalMessage, server: ServerInMemory) => void = () => undefined,
  env: Record<string, string> = {},
) {
  const out = textCapture();
  const input = typedInput(typed, () => out.text());
  const caller = await startCaller({ lines: input.lines, atKeyboard: false, out, answer, env });
  return { ...caller, input };
}

describe('starting the typed caller', () => {
  it('[T15] [F10] refuses production mode with one labelled line, before it opens or reads anything', async () => {
    const input = typedInput(['what is the total']);
    const { code, out, err, server, scheduler } = await startCaller({
      env: productionEnv(),
      lines: input.lines,
      atKeyboard: true,
    });
    expect(code()).toBe(1);
    expect(err.lines()).toEqual([labelled(PRODUCTION_REFUSAL)]);
    expect(PRODUCTION_REFUSAL).toMatch(/local development only/);
    expect(out.text()).toBe('');
    expect(server.dialled()).toEqual([]);
    expect(input.taken()).toBe(0);
    expect(input.openedWith()).toBeNull();
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[T15] [F10] refuses production mode the same way when the production configuration is incomplete', async () => {
    const input = typedInput(['/1']);
    const { code, out, err, server } = await startCaller({
      env: { APP_MODE: 'production' },
      lines: input.lines,
      atKeyboard: true,
    });
    expect(code()).toBe(1);
    expect(err.lines()).toEqual([labelled(PRODUCTION_REFUSAL)]);
    expect(out.text()).toBe('');
    expect(server.dialled()).toEqual([]);
    expect(input.taken()).toBe(0);
  });

  it('[F10] names the refused keys of a local configuration, every line labelled, and opens nothing', async () => {
    const input = typedInput(['/1']);
    const { code, out, err, server } = await startCaller({
      env: { VOICE_FLOW: 'nonsense' },
      lines: input.lines,
      atKeyboard: true,
    });
    expect(code()).toBe(1);
    expect(err.lines()[0]).toBe(labelled('The configuration was refused:'));
    expect(err.lines().some((line) => line.startsWith(labelled('VOICE_FLOW: ')))).toBe(true);
    expectAllLabelled(err.lines());
    expect(out.text()).toBe('');
    expect(server.dialled()).toEqual([]);
    expect(input.taken()).toBe(0);
  });

  it('[F10] dials the configured port', async () => {
    const usual = await startCaller({ lines: keyboard().lines, atKeyboard: true });
    expect(usual.server.dialled()).toEqual([DEFAULT_PORT]);
    const other = await startCaller({
      env: { PORT: '4321' },
      lines: keyboard().lines,
      atKeyboard: true,
    });
    expect(other.server.dialled()).toEqual([4321]);
    expect(other.out.text()).toContain('on the server at port 4321');
  });

  it('[F10] says in one labelled sentence on standard error why no call could start, and exits 1', async () => {
    const sentences = new Set<string>();
    for (const refuse of ['noServer', 'noTypedCall', 'refused', 'failed'] as const) {
      const input = typedInput(['/1']);
      const run = await startCaller({ lines: input.lines, atKeyboard: true, refuse });
      expect(run.code()).toBe(1);
      expect(run.err.lines()).toEqual([labelled(dialFailureLine(refuse, DEFAULT_PORT))]);
      expect(run.err.text()).toContain('port 3000');
      expect(run.out.text()).toBe('');
      expect(input.openedWith()).toBeNull();
      expect(run.scheduler.pendingCount()).toBe(0);
      sentences.add(run.err.text());
    }
    expect(sentences.size).toBe(4);
    const noServer = dialFailureLine('noServer', DEFAULT_PORT);
    expect(noServer).toMatch(/^No server is running on port 3000/);
    expect(noServer).toContain('npm run dev:mock');
    expect(noServer).toContain('another terminal');
    expect(dialFailureLine('noTypedCall', DEFAULT_PORT)).toContain(
      "not this project's server in local mode",
    );
  });
});

describe('the banner', () => {
  it('[F10] comes first: a mocked call, how to type keys and how to hang up', async () => {
    const { out } = await greeted();
    const expected = bannerLines(DEFAULT_PORT).map(labelled);
    const banner = out.lines().slice(0, expected.length);
    expect(banner).toEqual(expected);
    expect(banner[0]).toBe(
      labelled('Mocked call for local development only. This is not a real phone call.'),
    );
    for (const line of INPUT_SCHEME) expect(banner).toContain(labelled(line));
    const text = banner.join('\n');
    expect(text).toContain('/1 presses 1');
    expect(text).toContain(`${HANG_UP_COMMAND} hangs up`);
    expectAllLabelled(out.lines());
  });

  it('[F10] says where the call runs and what "(more)" means', () => {
    const text = bannerLines(4321).join('\n');
    expect(text).toContain('no phone line, no telephony provider and no real speech');
    expect(text).toContain('The call runs on the server at port 4321');
    expect(text).toContain('the register and the cashier page of that server');
    expect(text).toContain('"(more)" means that the agent has not finished.');
  });

  it('[F10] says when a 1 that confirms a request counts, and calls no key early', () => {
    const banner = bannerLines(DEFAULT_PORT);
    expect(banner).toContain(
      'A 1 that confirms a request counts only after the whole request has been shown; before that it sends nothing, and the agent says so.',
    );
    expect(banner.join('\n')).not.toMatch(/early/i);
  });

  it('[F10] says that this terminal tells the server when a line is finished, and that a phone call does not work that way', () => {
    expect(bannerLines(DEFAULT_PORT)).toContain(
      'The server learns that the agent has finished a line because this terminal tells it, once it has shown the line to its end; a phone call does not work that way.',
    );
  });

  it('[F10] claims nothing that is no longer so and nothing it does not know', () => {
    const text = bannerLines(DEFAULT_PORT).join('\n');
    for (const old of [/only in this process/i, /demo basket/i, /never taken/i, /no register/i]) {
      expect(text).not.toMatch(old);
    }
    for (const unknown of [/voice flow/i, /tracker/i, /AI provider/i, /language model/i]) {
      expect(text).not.toMatch(unknown);
    }
  });
});

describe('showing what the agent says', () => {
  it('[F10] shows a line sentence by sentence, and reports it once, only after its last sentence', async () => {
    const { out, server, scheduler } = await startCaller({
      lines: keyboard().lines,
      atKeyboard: true,
    });
    const banner = out.lines().length;
    expect(server.say(GREETING)).toBe(1);
    await scheduler.advanceByAsync(799);
    expect(out.lines()).toHaveLength(banner);
    await scheduler.advanceByAsync(1);
    expect(out.lines().slice(banner)).toEqual(GREETING_SHOWN.slice(0, 1));
    await scheduler.advanceByAsync(479);
    expect(server.received()).toEqual([]);
    await scheduler.advanceByAsync(1);
    expect(out.lines().slice(banner)).toEqual(GREETING_SHOWN);
    expect(server.received()).toEqual([
      { at: START_MS + GREETING_MS, message: { type: 'shown', line: 1 } },
    ]);
    await scheduler.advanceByAsync(60_000);
    expect(server.received()).toHaveLength(1);
  });

  it('[F10] shows two lines that come together one after the other, and reports each by its number', async () => {
    const { server, scheduler, since } = await greeted();
    server.send({ type: 'line', line: 7, text: 'Sending your request.' });
    server.send({ type: 'line', line: 8, text: 'It is on the screen now.' });
    await scheduler.advanceByAsync(10_000);
    expect(since()).toEqual([agent('Sending your request.'), agent('It is on the screen now.')]);
    expect(server.received().slice(1)).toEqual([
      { at: START_MS + GREETING_MS + 480, message: { type: 'shown', line: 7 } },
      { at: START_MS + GREETING_MS + 480 + 960, message: { type: 'shown', line: 8 } },
    ]);
  });

  it('[F10] notes a setting the call changed and any other message, and does nothing else with them', async () => {
    const { server, scheduler, since } = await greeted();
    server.send({ type: 'setting', name: 'interruptible', value: 'dtmf' });
    server.send({ type: 'setting', name: 'dtmfDetection', value: true });
    server.send({ type: 'note', sent: 'hints' });
    expect(since()).toEqual([
      labelled('(Setting: interruptible is now dtmf.)'),
      labelled('(Setting: dtmfDetection is now true.)'),
      labelled('(The agent sent a hints message, which does nothing in a typed call.)'),
    ]);
    await scheduler.advanceByAsync(10_000);
    expect(server.messages()).toEqual([{ type: 'shown', line: 1 }]);
  });
});

describe('typing at a keyboard', () => {
  it('[F10] sends a sentence and keys at once, and prints what was typed', async () => {
    const { server, type, since } = await greeted();
    await type('what is the total');
    await type('/12#');
    expect(server.messages().slice(1)).toEqual([
      { type: 'speech', text: 'what is the total' },
      { type: 'keys', keys: ['1', '2', '#'] },
    ]);
    expect(since()).toEqual([
      labelled('You said: what is the total'),
      labelled('You pressed: 1 2 #'),
    ]);
  });

  it('[F10] sends a key while the agent has not finished, before the line is reported, and notes that the agent had not finished', async () => {
    const { server, scheduler, type, since } = await greeted();
    server.say('Ask the cashier to change it? Press 1 to send it.');
    await scheduler.advanceByAsync(1_000);
    await type('/1');
    expect(server.messages().at(-1)).toEqual({ type: 'keys', keys: ['1'] });
    await scheduler.advanceByAsync(10_000);
    expect(server.messages().slice(1)).toEqual([
      { type: 'keys', keys: ['1'] },
      { type: 'shown', line: 2 },
    ]);
    await type('/1');
    expect(since()).toEqual([
      agent(`Ask the cashier to change it?${MORE_MARK}`),
      labelled(`You pressed: 1${NOT_FINISHED_NOTE}`),
      agent('Press 1 to send it.'),
      labelled('You pressed: 1'),
    ]);
  });

  it('[F10] sends keys typed while a line that is no readback is shown, with a plain note that does not say whether they count', async () => {
    const { server, scheduler, type, since } = await greeted();
    server.say('Enter the six-digit code from the cashier. The star key clears it.');
    await scheduler.advanceByAsync(1_120);
    await type('/123456');
    expect(server.messages().slice(1)).toEqual([
      { type: 'keys', keys: ['1', '2', '3', '4', '5', '6'] },
    ]);
    expect(since()).toEqual([
      agent(`Enter the six-digit code from the cashier.${MORE_MARK}`),
      labelled('You pressed: 1 2 3 4 5 6 (the agent had not finished)'),
    ]);
    expect(NOT_FINISHED_NOTE).not.toMatch(/early|count|sent/i);
  });

  it('[F10] notes keys from the moment a line comes, and a sentence never', async () => {
    const { server, type, since } = await greeted();
    server.say('One moment.');
    await type('/7');
    await type('wait');
    expect(since()).toEqual([
      labelled(`You pressed: 7${NOT_FINISHED_NOTE}`),
      labelled('You said: wait'),
    ]);
  });

  it('[F10] does not send a sentence or a row of keys over the limit, and says so', async () => {
    const { server, type, since } = await greeted();
    const longest = 'a'.repeat(MAX_TYPED_SENTENCE_LENGTH);
    await type(longest);
    await type(`${longest}a`);
    await type(`/${'1'.repeat(MAX_TYPED_KEYS)}`);
    await type(`/${'1'.repeat(MAX_TYPED_KEYS + 1)}`);
    expect(server.messages().slice(1)).toEqual([
      { type: 'speech', text: longest },
      { type: 'keys', keys: Array.from({ length: MAX_TYPED_KEYS }, () => '1') },
    ]);
    const printed = since();
    expect(printed).toHaveLength(4);
    expect(printed[1]).toBe(
      labelled('That sentence was not sent: it is longer than 1000 characters.'),
    );
    expect(printed[3]).toBe(labelled('Those keys were not sent: there are more than 32.'));
  });

  it('[F10] prints the scheme again for the help command and for a line that is not a command, and sends nothing', async () => {
    const { server, type, since } = await greeted();
    await type('/help');
    await type('');
    await type('/nope');
    const scheme = INPUT_SCHEME.map(labelled);
    expect(since()).toEqual([...scheme, labelled('That is not a command.'), ...scheme]);
    expect(server.messages()).toEqual([{ type: 'shown', line: 1 }]);
  });
});

describe('typed lines from a pipe', () => {
  it('[F10] starts reading the input before the call says anything, so no early line is lost', async () => {
    const { input } = await piped(['/hangup']);
    const before = input.openedWith();
    expect(before).toContain(labelled('Mocked call for local development only.'));
    expect(before).not.toContain('Agent:');
  });

  it('[F10] holds each line until every line is shown and nothing new has come for the quiet time', async () => {
    const { server, scheduler, input, finish } = await piped(['/1', '/2'], (message, to) => {
      if (message.type === 'keys' && message.keys[0] === '1') to.say('One moment. Done.');
    });
    server.say(GREETING);
    await scheduler.advanceByAsync(GREETING_MS + MIN_QUIET_MS - QUIET_POLL_MS);
    expect(input.taken()).toBe(0);
    expect(await finish()).toBe(0);
    const sent = server.received();
    expect(sent.map((entry) => entry.message)).toEqual([
      { type: 'shown', line: 1 },
      { type: 'keys', keys: ['1'] },
      { type: 'shown', line: 2 },
      { type: 'keys', keys: ['2'] },
    ]);
    const at = sent.map((entry) => entry.at);
    for (const [shown, key] of [
      [0, 1],
      [2, 3],
    ] as const) {
      const held = (at[key] ?? 0) - (at[shown] ?? 0);
      expect(held).toBeGreaterThanOrEqual(MIN_QUIET_MS);
      expect(held).toBeLessThanOrEqual(MIN_QUIET_MS + QUIET_POLL_MS);
    }
  });

  it('[F10] holds a key for longer than the configured guard window', async () => {
    const guardMs = 4_000;
    const { server, finish } = await piped(['/1'], undefined, {
      CONSENT_GUARD_MS: String(guardMs),
    });
    server.say(GREETING);
    expect(await finish()).toBe(0);
    const [shown, key] = server.received();
    expect(key?.message).toEqual({ type: 'keys', keys: ['1'] });
    expect((key?.at ?? 0) - (shown?.at ?? 0)).toBeGreaterThanOrEqual(guardMs + QUIET_MARGIN_MS);
    expect(QUIET_MARGIN_MS).toBeGreaterThan(0);
  });

  it('[F10] waits for the answer to a sentence, for at most the model timeout and a grace', async () => {
    const answerMs = MODEL_TIMEOUT_MS + ANSWER_GRACE_MS;
    const { server, scheduler, finish } = await piped(['first', 'second', '/3']);
    server.say(GREETING);
    await scheduler.advanceByAsync(GREETING_MS + MIN_QUIET_MS + QUIET_POLL_MS);
    expect(server.messages().at(-1)).toEqual({ type: 'speech', text: 'first' });
    const askedAt = server.received().at(-1)?.at ?? 0;

    // An answer that comes late, after more than the quiet time.
    await scheduler.advanceByAsync(2_500);
    expect(server.messages()).toHaveLength(2);
    server.say('Yes.');
    await scheduler.advanceByAsync(400 + MIN_QUIET_MS + QUIET_POLL_MS);
    const second = server.received().at(-1);
    expect(second?.message).toEqual({ type: 'speech', text: 'second' });
    expect((second?.at ?? 0) - askedAt).toBeLessThan(answerMs);

    // No answer at all.
    expect(await finish()).toBe(0);
    const third = server.received().at(-1);
    expect(third?.message).toEqual({ type: 'keys', keys: ['3'] });
    const waited = (third?.at ?? 0) - (second?.at ?? 0);
    expect(waited).toBeGreaterThanOrEqual(answerMs);
    expect(waited).toBeLessThanOrEqual(answerMs + QUIET_POLL_MS);
  });

  it('[F10] waits at the start for the call to speak first, for at most the same time', async () => {
    const { server, finish } = await piped(['/1']);
    expect(await finish()).toBe(0);
    const key = server.received()[0];
    expect((key?.at ?? 0) - START_MS).toBeGreaterThanOrEqual(MODEL_TIMEOUT_MS + ANSWER_GRACE_MS);
  });

  it('[F10] holds a line that was slow to come while the agent speaks again', async () => {
    const slow = keyboard();
    const { server, scheduler } = await startCaller({ lines: slow.lines, atKeyboard: false });
    server.say(GREETING);
    await scheduler.advanceByAsync(20_000);
    server.say('Your bill now shows one packet.');
    slow.type('/1');
    await scheduler.advanceByAsync(960 + MIN_QUIET_MS - QUIET_POLL_MS);
    expect(server.messages().at(-1)).toEqual({ type: 'shown', line: 2 });
    await scheduler.advanceByAsync(2 * QUIET_POLL_MS);
    expect(server.messages().at(-1)).toEqual({ type: 'keys', keys: ['1'] });
  });

  it('[F10] hands over the lines until the input ends, then hangs up and exits 0', async () => {
    const { server, scheduler, out, err, input, finish } = await piped(
      ['', 'what is the total'],
      (message, to) => {
        if (message.type === 'speech') to.say('Nine hundred rupees.');
      },
    );
    server.say(GREETING);
    expect(await finish()).toBe(0);
    expect(out.lines().slice(bannerLines(DEFAULT_PORT).length)).toEqual([
      ...GREETING_SHOWN,
      labelled('You said: what is the total'),
      agent('Nine hundred rupees.'),
      labelled('End of input.'),
      labelled('You hung up.'),
    ]);
    expect(input.taken()).toBe(2);
    expect(server.hungUp()).toBe(true);
    expect(err.text()).toBe('');
    expectAllLabelled(out.lines());
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F10] stops reading when the agent ends the call, and exits 0', async () => {
    const { server, out, input, finish } = await piped(
      ['what is the total', '/2', 'what is the total', '/1'],
      (message, to) => {
        if (message.type === 'speech') to.say('Nine hundred rupees.');
        if (message.type === 'keys') {
          to.say('Goodbye.');
          to.send({ type: 'end' });
          to.close('ended');
        }
      },
    );
    server.say(GREETING);
    expect(await finish()).toBe(0);
    expect(input.taken()).toBe(2);
    expect(input.stopped()).toBe(true);
    expect(out.lines().slice(-2)).toEqual([
      agent('Goodbye.'),
      labelled('The agent ended the call.'),
    ]);
    expect(out.text()).not.toContain('End of input.');
  });
});

describe('the end of a typed call', () => {
  it('[F10] the hang-up command hangs up at once, and nothing after it is sent, shown or timed', async () => {
    const { server, scheduler, typing, type, since, code } = await greeted();
    server.say('One moment. Done.');
    await type('/hangup');
    expect(code()).toBe(0);
    expect(server.hungUp()).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
    typing.type('/1');
    await scheduler.advanceByAsync(10_000);
    expect(since()).toEqual([labelled('You hung up.')]);
    expect(server.messages()).toEqual([{ type: 'shown', line: 1 }]);
  });

  it('[F10] the hang-up command in a pipe ends the reading', async () => {
    const { server, out, input, finish } = await piped(['/hangup', 'what is the total', '/1']);
    server.say(GREETING);
    expect(await finish()).toBe(0);
    expect(input.taken()).toBe(1);
    expect(input.stopped()).toBe(true);
    expect(out.lines().at(-1)).toBe(labelled('You hung up.'));
    expect(out.text()).not.toContain('You said');
  });

  it('[F10] Ctrl-C hangs up at once, also while the agent has not finished, and a second one does nothing', async () => {
    const { server, scheduler, since, code, interrupt, listens } = await greeted();
    server.say('One moment. Done.');
    interrupt();
    interrupt();
    expect(since()).toEqual([labelled('You hung up.')]);
    await scheduler.advanceByAsync(0);
    expect(code()).toBe(0);
    expect(server.hungUp()).toBe(true);
    expect(listens()).toBe(false);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F10] Ctrl-C hangs up at once while a piped line waits for the call to be quiet, and sends no line', async () => {
    // The first line is not read yet; then a line is read, and the agent speaks while it waits.
    const unread = await piped(['/1']);
    unread.server.say(GREETING);
    unread.interrupt();
    await unread.scheduler.advanceByAsync(0);
    expect(unread.code()).toBe(0);
    expect(unread.input.taken()).toBe(0);
    expect(unread.out.lines().at(-1)).toBe(labelled('You hung up.'));
    expect(unread.scheduler.pendingCount()).toBe(0);

    const slow = keyboard();
    const held = await startCaller({ lines: slow.lines, atKeyboard: false });
    held.server.say(GREETING);
    await held.scheduler.advanceByAsync(20_000);
    held.server.say('Your bill now shows one packet.');
    slow.type('/1');
    await held.scheduler.advanceByAsync(1_200);
    expect(held.code()).toBeNull();
    held.interrupt();
    await held.scheduler.advanceByAsync(0);
    expect(held.code()).toBe(0);
    expect(held.out.lines().at(-1)).toBe(labelled('You hung up.'));
    expect(held.server.messages()).toEqual([
      { type: 'shown', line: 1 },
      { type: 'shown', line: 2 },
    ]);
    expect(held.scheduler.pendingCount()).toBe(0);
  });

  it('[F10] listens for Ctrl-C only while a call is on', async () => {
    const refused = await startCaller({
      lines: keyboard().lines,
      atKeyboard: true,
      refuse: 'noServer',
    });
    expect(refused.listens()).toBe(false);
    const { server, scheduler, listens } = await greeted();
    expect(listens()).toBe(true);
    server.send({ type: 'end' });
    await scheduler.advanceByAsync(0);
    expect(listens()).toBe(false);
  });

  it('[F10] the end of the input at a keyboard hangs up at once', async () => {
    const { server, scheduler, typing, since, code } = await greeted();
    server.say('One moment. Done.');
    typing.end();
    await scheduler.advanceByAsync(0);
    expect(code()).toBe(0);
    expect(since()).toEqual([labelled('End of input.'), labelled('You hung up.')]);
    expect(server.hungUp()).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F10] the agent ending the call shows what is still to be shown, then says so', async () => {
    const { server, scheduler, type, since, code } = await greeted();
    server.say('Thank you. Goodbye.');
    server.send({ type: 'end' });
    server.close('ended');
    await scheduler.advanceByAsync(400);
    expect(code()).toBeNull();
    await type('/1');
    await scheduler.advanceByAsync(400);
    expect(code()).toBe(0);
    expect(since()).toEqual([
      agent(`Thank you.${MORE_MARK}`),
      labelled('That was not sent: the agent is ending the call.'),
      agent('Goodbye.'),
      labelled('The agent ended the call.'),
    ]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F10] the agent ending the call with everything shown ends it at once, also when the socket stays open', async () => {
    const { server, scheduler, since, code } = await greeted();
    server.send({ type: 'end' });
    await scheduler.advanceByAsync(0);
    expect(code()).toBe(0);
    expect(since()).toEqual([labelled('The agent ended the call.')]);
    expect(server.hungUp()).toBe(true);
  });

  it('[F10] a hang-up while the last words are shown still ends the call at once', async () => {
    const { server, type, since, code } = await greeted();
    server.say('Thank you. Goodbye.');
    server.send({ type: 'end' });
    await type('/hangup');
    expect(code()).toBe(0);
    expect(since()).toEqual([labelled('You hung up.')]);
  });

  it('[F10] every other close is said in one sentence, nothing more is shown, and it exits 0 after a call that ran', async () => {
    const cases: readonly (readonly [TypedCallClose | number, RegExp])[] = [
      ['goingAway', /server stopped, so the call is over/],
      ['failed', /failed on the server/],
      ['unreadable', /could not read what this terminal sent/],
      ['busy', /as many calls as it takes/],
      [1006, /connection to the server was lost, so the call is over/],
      [1005, /connection to the server was lost/],
    ];
    for (const [why, words] of cases) {
      const { server, scheduler, since, code } = await greeted();
      server.say('One moment. Done.');
      server.close(why);
      await scheduler.advanceByAsync(10_000);
      expect(code()).toBe(0);
      expect(since()).toHaveLength(1);
      expect(since()[0]).toMatch(words);
      expectAllLabelled(since());
      expect(scheduler.pendingCount()).toBe(0);
    }
  });

  it('[F10] exits 1 when the server closed before the call said anything', async () => {
    for (const why of ['busy', 'failed', 'goingAway', 'ended', 1006] as const) {
      const { server, scheduler, code } = await startCaller({
        lines: keyboard().lines,
        atKeyboard: true,
      });
      server.close(why);
      await scheduler.advanceByAsync(0);
      expect(code()).toBe(1);
      expect(scheduler.pendingCount()).toBe(0);
    }
  });

  it('[F10] the code of an ended call says that the agent ended it only once the server has said something', async () => {
    const silent = await startCaller({ lines: keyboard().lines, atKeyboard: true });
    silent.server.close('ended');
    expect(silent.out.lines().at(-1)).toBe(labelled('The server ended the call before it began.'));
    const spoke = await greeted();
    spoke.server.close('ended');
    await spoke.scheduler.advanceByAsync(0);
    expect(spoke.since()).toEqual([labelled('The agent ended the call.')]);
    expect(spoke.code()).toBe(0);
  });

  it('[F10] a message from the server that is not one of the contract ends the call', async () => {
    for (const frame of [null, 'not json', '{"type":"line","line":0,"text":"x"}']) {
      const { server, scheduler, since, code } = await greeted();
      server.sendFrame(frame);
      await scheduler.advanceByAsync(0);
      expect(code()).toBe(0);
      expect(since()).toEqual([
        labelled('This terminal could not read what the server sent, so it ended the call.'),
      ]);
      expect(server.hungUp()).toBe(true);
    }
  });

  it('[F10] input that fails ends the run with the socket closed and no timer left', async () => {
    const broken: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('broken input')) }),
    };
    const caller = await startCaller({ lines: broken, atKeyboard: true });
    expect(() => caller.code()).toThrow('the typed caller failed');
    expect(caller.server.hungUp()).toBe(true);
    expect(caller.scheduler.pendingCount()).toBe(0);
  });

  it('[F10] every printed line of a whole call carries the mocked-call label', async () => {
    const { server, scheduler, out, type, typing, code } = await greeted();
    server.send({ type: 'setting', name: 'interruptible', value: 'any' });
    for (const line of ['what is the total', '/1', '/*', '/help', '/x']) await type(line);
    server.say('First line.\nSecond line.');
    await type('/2');
    await scheduler.advanceByAsync(5_000);
    typing.end();
    await scheduler.advanceByAsync(0);
    expect(code()).toBe(0);
    expect(out.lines().length).toBeGreaterThan(25);
    expectAllLabelled(out.lines());
    expect(out.text().endsWith('\n')).toBe(true);
  });
});
