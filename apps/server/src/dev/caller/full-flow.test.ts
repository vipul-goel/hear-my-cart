import { CallHandleSchema } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  closeAllTestApps,
  createTestApp,
  type TestApp,
} from '../../../../../tests/support/harness.js';
import { joinSeparatedDigits, type LineCapture } from '../../logging/index.js';
import {
  SPEECH_PER_WORD_MS,
  WORDS_HANDED_OVER_MS,
  countSpokenWords,
} from '../../voice/session/call/certainly-after.js';
import { SILENCE_MS } from '../../voice/session/call/silence.js';
import { servicesOfApp } from '../../wiring/test-support.js';
import { act, laneWithSample, scopeOf, type World } from '../inject/test-support.js';
import { MOCK_CALL_LABEL } from './label.js';
import {
  BILL_READ,
  DEMO_READ,
  SCANNED_AFTER_MS,
  SCANS_READ,
  runPiped,
  runPipedDemo,
  shownAs,
  socketCount,
  startTerminal,
  type RunningTerminal,
} from './real-server/test-support.js';
import { isSentence, keyboard, labelled } from './test-support.js';

/*
 * Whole typed calls with the default settings: the terminal's own client dials the real server,
 * which runs the full conversation over the register. What is printed is written out here sentence
 * by sentence, so that a changed word, pause or order is seen.
 */

afterEach(closeAllTestApps);

const ASK_COFFEES = 'how many instant coffees';
const ASK_ONE_COFFEE = 'make the instant coffee one';

const WELCOME = shownAs(
  'Welcome to Hear My Cart.',
  'I am an automated AI assistant, and this store is a simulation.',
  'Please do not say personal or payment details on this call.',
  'To try the demo, say demo.',
  'If you have a code from the cashier, say code.',
);
const SOLO_STARTED = shownAs('This is a solo demo, and the cashier is simulated.');
const TWO_COFFEES = shownAs('Instant coffee.', 'Two packets are on the register.');
const READBACK = shownAs(
  'Instant coffee, 200 g packet.',
  'Ask the cashier to change two packets to one?',
  'Please say yes to send it, or no to cancel it.',
);
const TOO_EARLY = shownAs('That key came too early, so it did not count.', 'Nothing was sent.');
const CANCELLED = shownAs('Request cancelled.', 'Nothing was sent.');
const NO_REQUEST = shownAs('You have not sent a request on this call.');
const SENDING = shownAs('Sending your request.');
const RECEIVED = shownAs('The simulated cashier received your request and is checking it.');
const NOW_ONE_PACKET = shownAs(
  'Your bill now shows one packet.',
  'Your current total is nine hundred rupees.',
);
const ASK_ANOTHER = shownAs("Ask about another item, or say, I'm finished.");

const pressed = (keys: string): string => labelled(`You pressed: ${keys}`);
const said = (words: string): string => labelled(`You said: ${words}`);
const END_OF_INPUT = [labelled('End of input.'), labelled('You hung up.')];

/** What holds of every run that is over. */
function expectCleanEnd(terminal: RunningTerminal): void {
  expect(terminal.code()).toBe(0);
  for (const line of terminal.out.lines()) expect(line.startsWith(MOCK_CALL_LABEL)).toBe(true);
  expect(terminal.out.text().endsWith('\n')).toBe(true);
  expect(terminal.err.text()).toBe('');
  expect(terminal.timers()).toBe(0);
}

function recordsOf(server: TestApp, message: string): Record<string, unknown>[] {
  return server.capture.records().filter((record) => record['msg'] === message);
}

/** A person at a keyboard, with a call on a server of its own that has said its welcome. */
async function atKeyboard() {
  const server = await createTestApp();
  const typing = keyboard();
  const { lines, onTyping } = typing;
  const terminal = await startTerminal(server, { lines, onTyping, atKeyboard: true });
  let taken = 0;
  /** What was printed since this was last asked. */
  const fresh = (): string[] => {
    const all = terminal.spoken();
    const since = all.slice(taken);
    taken = all.length;
    return since;
  };
  const heard = (): string[] => terminal.spoken().slice(taken);
  /** Lets the call go on until the last of these lines is on the screen, and expects just them. */
  const expectNext = async (...lines: readonly string[]): Promise<void> => {
    await terminal.until(() => heard().length >= lines.length, `"${lines.at(-1) ?? ''}"`);
    expect(fresh()).toEqual(lines);
  };
  /**
   * Types a line and lets the server read it. A sentence takes the time to think of it and to type
   * it, as the first one after the call reached its bill must: the server uses no words that can be
   * from before that. For a line of keys or a command no time passes.
   */
  const type = async (line: string): Promise<void> => {
    if (isSentence(line)) {
      await terminal.pass(WORDS_HANDED_OVER_MS);
      typing.begin();
      await terminal.pass(SPEECH_PER_WORD_MS * countSpokenWords(line));
    }
    typing.type(line);
    await terminal.settle();
  };
  await expectNext(...WELCOME);
  return { server, typing, terminal, type, fresh, expectNext };
}

describe('[F10] a solo demo in a typed call', () => {
  it('[F10] over lines from a pipe, a question is answered, the change is read back, a 1 after the readback sends it, and 9 has it reviewed, with the new total in words', async () => {
    const typed = ['/1', ASK_COFFEES, ASK_ONE_COFFEE, '/1', '/9'];
    const { terminal, input } = await runPipedDemo(await createTestApp(), typed);
    expect(terminal.spoken()).toEqual([
      ...WELCOME,
      pressed('1'),
      ...SOLO_STARTED,
      ...DEMO_READ,
      said(ASK_COFFEES),
      ...TWO_COFFEES,
      said(ASK_ONE_COFFEE),
      ...READBACK,
      pressed('1'),
      ...SENDING,
      ...RECEIVED,
      pressed('9'),
      ...NOW_ONE_PACKET,
      ...ASK_ANOTHER,
      ...END_OF_INPUT,
    ]);
    expect(input.taken()).toBe(typed.length);
    expectCleanEnd(terminal);
  });

  it('[F10] [T06] a piped "yes" after a readback sends the request, once', async () => {
    const typed = ['/1', ASK_ONE_COFFEE, 'yes', '/9'];
    const server = await createTestApp();
    const { terminal } = await runPipedDemo(server, typed);
    expect(terminal.spoken()).toEqual([
      ...WELCOME,
      pressed('1'),
      ...SOLO_STARTED,
      ...DEMO_READ,
      said(ASK_ONE_COFFEE),
      ...READBACK,
      said('yes'),
      ...SENDING,
      ...RECEIVED,
      pressed('9'),
      ...NOW_ONE_PACKET,
      ...ASK_ANOTHER,
      ...END_OF_INPUT,
    ]);
    expect(recordsOf(server, 'consent was given')).toHaveLength(1);
    expectCleanEnd(terminal);
  });

  it.each([
    ['1', '/1', pressed('1')],
    ['"demo"', 'demo', said('demo')],
  ])(
    '[F10] [T15] the first piped question after %s started a demo is used, and answered at once',
    async (_, start, printed) => {
      const { terminal } = await runPiped(await createTestApp(), [start, ASK_COFFEES]);
      expect(terminal.spoken()).toEqual([
        ...WELCOME,
        printed,
        ...SOLO_STARTED,
        // The pipe waits until the call is quiet: every item was scanned and read, one after another,
        // and the total is still to come.
        ...SCANS_READ,
        said(ASK_COFFEES),
        ...TWO_COFFEES,
        ...END_OF_INPUT,
      ]);
      expectCleanEnd(terminal);
    },
  );

  it('[F10] 2 after a readback cancels the request, and 6 then says that none was sent', async () => {
    const typed = ['/1', ASK_ONE_COFFEE, '/2', '/6'];
    const { terminal } = await runPipedDemo(await createTestApp(), typed);
    expect(terminal.spoken()).toEqual([
      ...WELCOME,
      pressed('1'),
      ...SOLO_STARTED,
      ...DEMO_READ,
      said(ASK_ONE_COFFEE),
      ...READBACK,
      pressed('2'),
      ...CANCELLED,
      pressed('6'),
      ...NO_REQUEST,
      ...END_OF_INPUT,
    ]);
    expectCleanEnd(terminal);
  });

  it('[F10] [F05] at a keyboard, a 1 typed while the readback is still being shown goes out at once and sends no request, and a fresh 1 after its end sends it', async () => {
    const { server, typing, terminal, type, expectNext } = await atKeyboard();
    const keysRead = (): number =>
      recordsOf(server, 'typed call message received').filter(
        (record) => record['relayType'] === 'dtmf',
      ).length;
    await type('/1');
    await expectNext(pressed('1'), ...SOLO_STARTED);
    // The simulated cashier scans the items one by one while nothing is typed, and the call reads them.
    await terminal.pass(SCANNED_AFTER_MS);
    await expectNext(...DEMO_READ);
    await type(ASK_ONE_COFFEE);
    await expectNext(said(ASK_ONE_COFFEE), ...READBACK.slice(0, 1));

    // The question of the readback, and how to answer it, are not on the screen yet.
    const [at, read] = [server.scheduler.now(), keysRead()];
    await type('/1');
    expect(keysRead()).toBe(read + 1);
    expect(server.scheduler.now()).toBe(at);
    expect(terminal.timers()).toBeGreaterThan(0);
    await expectNext(
      labelled('You pressed: 1 (the agent had not finished)'),
      ...READBACK.slice(1),
      ...TOO_EARLY,
    );
    // Nothing comes of that 1 later either. The line about it is now the last thing said, so after
    // a while of silence the question is asked again.
    await terminal.pass(SILENCE_MS);
    await expectNext(...READBACK);
    // The guard window after it passes, well before the call would ask for an answer.
    await terminal.pass(1_000);
    await expectNext();

    await type('/1');
    await expectNext(pressed('1'), ...SENDING, ...RECEIVED);
    typing.end();
    expect(await terminal.finish()).toBe(0);
    await expectNext(...END_OF_INPUT);
    expectCleanEnd(terminal);
  });
});

/** A typed sentence with two words that no template has. */
const SENTENCE = 'zebra marmalade how many instant coffees';

/**
 * A call that typed its way to a lane with the sample bill, that the cashier accepted, and that has
 * read the whole bill by itself.
 */
async function linkedAtKeyboard() {
  const person = await atKeyboard();
  const { server, type, expectNext } = person;
  const services = servicesOfApp(server.app.fastify);
  const world: World = { ...server, services };
  const { label } = await laneWithSample(world, 'Lane A');
  const { generation } = scopeOf(world, label);
  const applied = { outcome: 'applied' };
  expect(await act(world, label, { type: 'IssueCode', generation })).toEqual(applied);
  const code = services.pairing.laneView(label)?.state.code ?? '';
  expect(code).toMatch(/^\d{6}$/);

  await type('/2');
  await expectNext(pressed('2'), ...shownAs('Please say the six-digit code from the cashier.'));
  await type(`/${code}`);
  await expectNext(
    pressed(code.split('').join(' ')),
    ...shownAs('That is Lane A at Hear My Cart Demo Store.', 'Shall I connect you?'),
  );
  await type('/1');
  await expectNext(pressed('1'), ...shownAs('Waiting for the cashier to accept.'));
  const offerId = services.pairing.laneView(label)?.offer?.offerId;
  if (offerId === undefined) throw new Error('expected a call to accept');
  expect(await act(world, label, { type: 'AcceptPair', generation, offerId })).toEqual(applied);
  await expectNext(...shownAs('Connected.'));
  await expectNext(...BILL_READ);

  const call = CallHandleSchema.parse(recordsOf(server, 'typed call connected')[0]?.['call']);
  const linked = (): boolean => services.pairing.laneView(label)?.state.status === 'linked';
  expect(linked()).toBe(true);
  expect(services.pairing.linkOf(call)).not.toBeNull();
  return { ...person, services, call, code, linked };
}

describe('[F10] a staffed call typed at a terminal', () => {
  it.each([
    {
      how: 'the end of the input',
      end: (person: { typing: { end(): void } }) => {
        person.typing.end();
      },
      printed: END_OF_INPUT,
    },
    {
      how: '/hangup',
      end: (person: { typing: { type(line: string): void } }) => {
        person.typing.type('/hangup');
      },
      printed: [labelled('You hung up.')],
    },
  ])(
    '[F10] $how hangs up: the terminal says so and exits 0, and on the server the lane is free, the call has ended once and no socket is open',
    async ({ end, printed }) => {
      const person = await linkedAtKeyboard();
      const { server, terminal, services, call, linked, expectNext } = person;
      expect(socketCount(server)).toBe(1);

      end(person);
      expect(await terminal.finish()).toBe(0);
      await expectNext(...printed);
      expectCleanEnd(terminal);
      await terminal.until(() => socketCount(server) === 0, 'the server to let go of the socket');

      expect(linked()).toBe(false);
      expect(services.pairing.linkOf(call)).toBeNull();
      expect(recordsOf(server, 'typed call ended')).toMatchObject([{ call, reason: 'hungUp' }]);
      const teardowns = server.capture
        .records()
        .filter((record) => record['event'] === 'callTornDown');
      expect(teardowns).toMatchObject([{ call, outcome: 'ended' }]);
    },
  );

  it('[F10] [T15] no typed sentence and no typed code is in the server’s log of a whole call', async () => {
    const { server, typing, terminal, type, code, expectNext } = await linkedAtKeyboard();
    await type(SENTENCE);
    await expectNext(said(SENTENCE), ...TWO_COFFEES);
    await type(ASK_ONE_COFFEE);
    await expectNext(said(ASK_ONE_COFFEE), ...READBACK);
    await type('/2');
    await expectNext(pressed('2'), ...CANCELLED);
    typing.end();
    expect(await terminal.finish()).toBe(0);
    await terminal.until(() => socketCount(server) === 0, 'the server to let go of the socket');

    /** What of the typed input is in the log. A code is found also with its digits apart. */
    const typedIn = (captured: LineCapture): string[] => {
      const log = captured.lines.join('').toLowerCase();
      const words = [SENTENCE, 'zebra', 'marmalade', ASK_ONE_COFFEE, 'instant coffee'];
      const digits = joinSeparatedDigits(captured.textWithoutOwnedNumbers());
      return [
        ...words.filter((typed) => log.includes(typed)),
        ...(digits.includes(code) ? [code] : []),
      ];
    };
    const { capture } = server;
    expect(recordsOf(server, 'typed call message received').length).toBeGreaterThan(8);
    expect(recordsOf(server, 'typed call ended')).toHaveLength(1);
    expect(typedIn(capture)).toEqual([]);

    // The check does find each of them, once a line of the log has it.
    const write = (line: object): void => {
      capture.destination.write(`${JSON.stringify(line)}\n`);
    };
    write({ msg: 'heard', text: ASK_ONE_COFFEE });
    expect(typedIn(capture)).toEqual([ASK_ONE_COFFEE, 'instant coffee']);
    write({ msg: 'keys', keys: code.split('') });
    expect(typedIn(capture)).toEqual([ASK_ONE_COFFEE, 'instant coffee', code]);
    write({ msg: SENTENCE });
    expect(typedIn(capture)).toHaveLength(6);
  });
});

describe('[F10] the handshake of a typed call', () => {
  it('[F10] the terminal’s own client passes the server’s check of the handshake, which takes five headers and no other', async () => {
    const server = await createTestApp();
    const typing = keyboard();
    const terminal = await startTerminal(server, { lines: typing.lines, atKeyboard: true });
    // A refused handshake prints one sentence here, and the server logs why.
    expect(terminal.err.lines()).toEqual([]);
    expect(recordsOf(server, 'typed call handshake refused')).toEqual([]);
    expect(recordsOf(server, 'typed call connected')).toHaveLength(1);
    await terminal.until(() => terminal.spoken().length >= WELCOME.length, 'the welcome');
    expect(terminal.spoken()).toEqual(WELCOME);
    typing.end();
    expect(await terminal.finish()).toBe(0);
  });
});
