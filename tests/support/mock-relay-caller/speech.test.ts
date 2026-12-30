import { once } from 'node:events';
import { readFileSync } from 'node:fs';

import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { createLineCapture, createLogger } from '@hear-my-cart/server/logging';
import {
  createEventPlaybackTracker,
  type EventPlaybackTracker,
  type UtteranceId,
} from '@hear-my-cart/server/voice/session';
import { messages } from '@hear-my-cart/server/voice/twilio';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import {
  SPEECH_SPACING_MS,
  createMockRelayCaller,
  lateEnoughMs,
  sentencesOf,
  waitToSpeakMs,
  type MockRelayCaller,
  type RelayCall,
} from './index.js';

/*
 * The mock caller's speech events, against a stand-in server that says lines and answers a key, and
 * against the recorded kinds of sequence in `fixtures/relay/speech/`. The stand-in has the server's
 * own event tracker, so each sequence is also seen to be read as what it plays.
 */

interface Frame {
  readonly type: string;
  readonly name?: string;
  readonly value?: string;
  readonly digit?: string;
  readonly utteranceUntilInterrupt?: string;
  readonly voicePrompt?: string;
}

/** A frame as one word or two: what kind of event it is, without its text. */
const kindOf = ({ type, name, value }: Frame): string => {
  if (type !== 'info') return type;
  return name === 'tokensPlayed' ? name : `${String(name)} ${String(value)}`;
};

interface StandIn {
  readonly call: RelayCall;
  readonly scheduler: FakeScheduler;
  readonly tracker: EventPlaybackTracker;
  /** Every line it said, as `said`, and every frame it got, with its time, in the server's order. */
  readonly trace: { readonly at: number; readonly kind: string; readonly frame: Frame | null }[];
  /** What it says once a key has come and its clock runs. */
  answerKeysWith(...lines: readonly string[]): void;
  /** It says lines, which have reached the caller when this resolves. */
  say(...lines: readonly string[]): Promise<void>;
  readonly pass: (ms: number) => Promise<void>;
  frames(): Frame[];
  /** What the tracker says of each line, in the order they were said. */
  answers(): string[];
  hangUp(): Promise<void>;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function standIn(): Promise<StandIn> {
  const scheduler = createFakeScheduler(1_000_000);
  const { destination } = createLineCapture();
  const tracker = createEventPlaybackTracker({
    clock: scheduler,
    logger: createLogger({ destination }),
  });
  const trace: { at: number; kind: string; frame: Frame | null }[] = [];
  let answers: readonly string[] = [];
  let said = 0;

  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('expected a TCP port');
  let socket: WebSocket | null = null;
  const speak = (lines: readonly string[]): void => {
    for (const text of lines) {
      const id = `line ${String(said)}` as UtteranceId;
      said += 1;
      tracker.utteranceSent({ id, priority: 'answer', text, sentAt: scheduler.now() });
      trace.push({ at: scheduler.now(), kind: 'said', frame: null });
      socket?.send(JSON.stringify({ type: 'text', token: text, last: true }));
    }
  };
  server.on('connection', (connected) => {
    socket = connected;
    connected.on('message', (data: Buffer) => {
      const text = data.toString('utf8');
      const frame = JSON.parse(text) as Frame;
      const message = messages.relayMessages.parseInbound(text);
      if (message.type === 'setup') return;
      tracker.observe(message);
      trace.push({ at: scheduler.now(), kind: kindOf(frame), frame });
      // As the server does: a key is answered as soon as its timers run.
      if (frame.type === 'dtmf') scheduler.schedule(0, () => speak(answers));
    });
  });

  const caller: MockRelayCaller = createMockRelayCaller({
    target: `http://127.0.0.1:${String(address.port)}`,
    publicBaseUrl: 'https://example.com',
    accountSid: 'AC' + 'a'.repeat(32),
    signingSecret: 'q'.repeat(32),
  });
  cleanups.push(() => {
    caller.close();
    server.close();
  });
  const call = await caller.connect({
    twiml: {
      relayUrl: 'wss://example.com/voice/relay',
      actionUrl: 'https://example.com/voice/status',
      relayToken: null,
      attributes: {},
      parameters: {},
    },
  });
  await call.sync();
  return {
    call,
    scheduler,
    tracker,
    trace,
    answerKeysWith: (...lines) => {
      answers = lines;
    },
    async say(...lines) {
      speak(lines);
      await call.sync();
    },
    pass: (ms) => scheduler.advanceByAsync(ms),
    frames: () => trace.flatMap(({ frame }) => (frame === null ? [] : [frame])),
    answers: () =>
      Array.from({ length: said }, (_, line) =>
        tracker.answer(`line ${String(line)}` as UtteranceId),
      ),
    async hangUp() {
      call.hangUp();
      await call.closed;
    },
  };
}

interface Fixture {
  readonly steps: readonly {
    readonly at: number;
    readonly sent?: { readonly line: string; readonly text: string };
    readonly received?: Frame;
  }[];
  readonly answers: Readonly<Record<string, string>>;
  readonly callerBeganAt: number | null;
}

function fixture(name: string): Fixture {
  const url = new URL(`../../../fixtures/relay/speech/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Fixture;
}

/** Two short sentences can be reported together, so only that something was played is compared. */
const withoutRepeats = (kinds: readonly string[]): string[] =>
  kinds.filter((kind, index) => kind !== 'tokensPlayed' || kinds[index - 1] !== kind);

const MENU = 'This is a made-up menu. It goes on for a while. It ends here.';

describe('[T06] when a caller speaks so that the call can tell that the words are new', () => {
  it.each([
    ['Yes.', 3_120],
    ['Yes, please.', 3_720],
    ["I'm finished.", 3_720],
    ['What is my total?', 4_920],
    ['482 156', 9_720],
    ['482156', 9_720],
    ['It is 121', 7_320],
    ['It is one hundred and twenty one', 6_720],
    ['7', 3_720],
    ['four eight two', 4_320],
    ['...', 2_520],
    ['', 2_520],
  ] as const)('[T06] the words of "%s" come %i ms after the moment', (text, ms) => {
    expect(lateEnoughMs(text)).toBe(ms);
  });

  it('[T06] the caller waits that long without the time it takes to speak, and 2,520 ms at the least', () => {
    expect(waitToSpeakMs('Yes.')).toBe(2_520);
    expect(waitToSpeakMs('What is my total?')).toBe(4_920 - SPEECH_SPACING_MS.callerSpeech);
    expect(waitToSpeakMs('Yes.', 100)).toBe(3_020);
    for (const text of ['Yes.', 'Yes, please.', 'What is my total?']) {
      const wordsAt = waitToSpeakMs(text) + SPEECH_SPACING_MS.callerSpeech;
      expect(wordsAt, text).toBeGreaterThanOrEqual(lateEnoughMs(text));
    }
  });
});

describe('[F10] the mock caller plays speech as the platform reports it', () => {
  type Play = (h: StandIn) => Promise<void>;
  it.each<{ name: string; play: Play }>([
    { name: 'one-line-played-out', play: ({ call, pass }) => call.playOut({ pass }) },
    { name: 'joined-lines-played-out', play: ({ call, pass }) => call.playOut({ pass }) },
    {
      name: 'key-cut-answered-before-stop',
      play: async ({ call, pass }) => {
        await call.startPlaying({ pass, sentences: 1 });
        await call.cutWithKey('5', { pass, answered: 'before-stop' });
        await call.playOut({ pass });
      },
    },
    {
      name: 'key-cut-answered-after-stop',
      play: async ({ call, pass }) => {
        await call.startPlaying({ pass, sentences: 1 });
        await call.cutWithKey('5', { pass });
        await call.playOut({ pass });
      },
    },
    { name: 'cut-before-audio', play: ({ call, pass }) => call.cutByVoice('words', { pass }) },
    {
      name: 'voice-cut',
      play: async ({ call, pass }) => {
        await call.startPlaying({ pass, sentences: 1 });
        await call.cutByVoice('words', { pass });
      },
    },
    {
      name: 'caller-speech',
      play: async ({ call, pass }) => {
        await call.playOut({ pass });
        await call.speak('words', { pass });
      },
    },
    {
      name: 'caller-speech-reported-late',
      play: async ({ call, pass }) => {
        await call.playOut({ pass });
        await call.speak('words', { pass, reportedLate: true });
      },
    },
  ])(
    '[F10] $name: the same events and lines in the same order as the fixture, and the server’s tracker reads them alike',
    async ({ name, play }) => {
      const { steps, answers, callerBeganAt } = fixture(name);
      const firstEvent = steps.findIndex(({ received }) => received !== undefined);
      const texts = steps.flatMap(({ sent }) => (sent === undefined ? [] : [sent.text]));
      const h = await standIn();
      h.answerKeysWith(...texts.slice(firstEvent));
      await h.say(...texts.slice(0, firstEvent));
      await play(h);
      expect(withoutRepeats(h.trace.map(({ kind }) => kind))).toEqual(
        withoutRepeats(steps.map(({ received }) => (received ? kindOf(received) : 'said'))),
      );
      expect(h.answers()).toEqual(Object.values(answers));
      expect(h.tracker.callerSpeechStartedAt() === null).toBe(callerBeganAt === null);
      expect(h.call.unheard()).toEqual([]);
    },
  );

  it('[F10] reports what the server really said, sentence by sentence, also of a line that comes while others play', async () => {
    const h = await standIn();
    await h.say('First line. With two sentences.', 'Second line');
    await h.call.startPlaying({ pass: h.pass, sentences: 1 });
    expect(h.call.unheard()).toHaveLength(2);
    await h.say('Third line. It joins the others!');
    await h.call.playOut({ pass: h.pass });
    const played = h.frames().filter(({ name }) => name === 'tokensPlayed');
    expect(played.map(({ value }) => value)).toEqual([
      'First line.',
      'With two sentences.',
      'Second line',
      'Third line.',
      'It joins the others!',
    ]);
    expect(h.answers()).toEqual(['finished', 'finished', 'finished']);
    // The next line begins anew.
    await h.say('Fourth line.');
    expect(h.answers().at(-1)).toBe('unknown');
    await h.call.playOut({ pass: h.pass });
    expect(h.answers().at(-1)).toBe('finished');
  });

  it('[F10] a question with a sentence after it is reported by itself, or as one with that sentence when a test asks for it, for that speech only', async () => {
    const h = await standIn();
    const played = (): unknown[] =>
      h
        .frames()
        .filter(({ name }) => name === 'tokensPlayed')
        .map(({ value }) => value);
    const LINE = 'One item. Is it right? Say yes or no.';
    await h.say(LINE);
    await h.call.playOut({ pass: h.pass });
    expect(played()).toEqual(['One item.', 'Is it right?', 'Say yes or no.']);
    await h.say(LINE);
    await h.call.playOut({ pass: h.pass, questionsWithNext: true });
    expect(played().slice(3)).toEqual(['One item.', 'Is it right? Say yes or no.']);
    await h.say(LINE);
    await h.call.playOut({ pass: h.pass });
    expect(played().slice(5)).toEqual(['One item.', 'Is it right?', 'Say yes or no.']);
    expect(h.answers()).toEqual(['finished', 'finished', 'finished']);
  });

  it.each(['before-stop', 'after-stop', 'after-interrupt'] as const)(
    '[F10] a key that cuts the speech off, answered %s: a part of a sentence is reported, the interrupt follows within milliseconds, and the answer waits to be played',
    async (answered) => {
      const h = await standIn();
      h.answerKeysWith('Answer to the key.');
      await h.say(MENU);
      await h.call.startPlaying({ pass: h.pass, sentences: 1 });
      await h.call.cutWithKey('7', { pass: h.pass, answered });
      const from = h.trace.findIndex(({ kind }) => kind === 'dtmf');
      const since = h.trace.slice(from);
      const place = { 'before-stop': 1, 'after-stop': 2, 'after-interrupt': 4 }[answered];
      expect(since.map(({ kind }) => kind)).toEqual(
        ['dtmf', 'agentSpeaking off', 'tokensPlayed', 'interrupt'].toSpliced(place, 0, 'said'),
      );
      const [key] = since;
      const interrupt = since.find(({ kind }) => kind === 'interrupt');
      expect(key?.frame?.digit).toBe('7');
      expect((interrupt?.at ?? 0) - (key?.at ?? 0)).toBeLessThanOrEqual(14);
      const part = since.find(({ kind }) => kind === 'tokensPlayed')?.frame?.value ?? '';
      const [first, second = ''] = sentencesOf(MENU);
      expect(second.startsWith(part) && part.length > 0 && part !== second).toBe(true);
      expect(interrupt?.frame?.utteranceUntilInterrupt).toBe(`${String(first)} ${part}`);
      expect(h.answers()).toEqual(['interrupted', 'unknown']);
      expect(h.call.unheard()).toEqual(['Answer to the key.']);
      await h.call.playOut({ pass: h.pass });
      expect(h.answers()).toEqual(['interrupted', 'finished']);
    },
  );

  it('[F10] the caller’s words come after the events about them, and speech in silence cuts nothing off', async () => {
    const h = await standIn();
    await h.say('One line.');
    await h.call.playOut({ pass: h.pass });
    const began = h.scheduler.now();
    await h.call.speak('made-up words', { pass: h.pass });
    expect(h.tracker.callerSpeechStartedAt()).toBe(began);
    expect(h.frames().at(-1)?.voicePrompt).toBe('made-up words');
    expect(h.frames().map(({ type }) => type)).not.toContain('interrupt');
    expect(h.scheduler.now() - began).toBe(
      SPEECH_SPACING_MS.callerSpeech + SPEECH_SPACING_MS.together,
    );
  });

  it('[F10] without a way to let time pass the same messages come at once', async () => {
    const h = await standIn();
    h.answerKeysWith('Answer to the key.');
    await h.say(MENU);
    const start = h.scheduler.now();
    await h.call.startPlaying({ sentences: 2 });
    await h.call.cutWithKey('7');
    expect(h.trace.map(({ kind }) => kind)).toEqual([
      'said',
      'agentSpeaking on',
      'tokensPlayed',
      'tokensPlayed',
      'dtmf',
      'agentSpeaking off',
      'tokensPlayed',
      'interrupt',
    ]);
    expect(h.scheduler.now()).toBe(start);
    // The stand-in's clock stood still, so it answers only now.
    await h.pass(0);
    await h.call.sync();
    expect(h.call.unheard()).toEqual(['Answer to the key.']);
  });

  it('[F10] it plays nothing that was not said, reports no last sentence too early, and sends nothing on a closed call', async () => {
    const h = await standIn();
    await expect(h.call.playOut()).rejects.toThrow(/no speech to play/);
    await expect(h.call.cutWithKey('7')).rejects.toThrow(/no speech to play/);
    await expect(h.call.cutByVoice('words')).rejects.toThrow(/no speech to cut off/);
    await h.say('One line. Two sentences.');
    await expect(h.call.startPlaying({ sentences: 2 })).rejects.toThrow(/last sentence/);
    await h.call.playOut();
    await expect(h.call.playOut()).rejects.toThrow(/no speech to play/);
    await h.say('Another line.');
    const before = h.trace.length;
    await h.hangUp();
    for (const attempt of [
      h.call.playOut(),
      h.call.startPlaying(),
      h.call.cutWithKey('7'),
      h.call.cutByVoice('words'),
      h.call.speak('words'),
    ]) {
      await expect(attempt).rejects.toThrow(/closed/);
    }
    expect(h.trace).toHaveLength(before);
  });
});
