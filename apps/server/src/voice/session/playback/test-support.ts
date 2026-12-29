import { readFileSync, readdirSync } from 'node:fs';

import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';

import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { RelayCallMessage } from '../../twilio/types.js';
import type { EventPlaybackTracker, PlaybackAnswer, SentUtterance, UtteranceId } from '../types.js';
import { createEventPlaybackTracker } from './index.js';

/*
 * The platform's messages about speech, for tests of the tracker and of the session. Their names,
 * their fields, the orders they are put in here, and the values `on` and `off` are those of live
 * calls. Every text, key and identifier is made up.
 */

/** A message as it comes over the relay socket. */
export type Wire = Readonly<Record<string, unknown>>;

/** The call begins to speak, and stops. */
export const SPEECH_ON: Wire = Object.freeze({ type: 'info', name: 'agentSpeaking', value: 'on' });
export const SPEECH_OFF: Wire = Object.freeze({
  type: 'info',
  name: 'agentSpeaking',
  value: 'off',
});
/** The caller begins to speak, and stops. */
export const CALLER_ON: Wire = Object.freeze({ type: 'info', name: 'clientSpeaking', value: 'on' });
export const CALLER_OFF: Wire = Object.freeze({
  type: 'info',
  name: 'clientSpeaking',
  value: 'off',
});
export const INTERRUPT: Wire = Object.freeze({
  type: 'interrupt',
  utteranceUntilInterrupt: 'Ask the cashier',
  durationUntilInterruptMs: 900,
});
export const PLATFORM_ERROR: Wire = Object.freeze({ type: 'error', description: 'synthetic' });

/** A piece of what the call says has been played. */
export const piece = (text: string): Wire =>
  Object.freeze({ type: 'info', name: 'tokensPlayed', value: text });
export const keyPress = (digit = '5'): Wire => Object.freeze({ type: 'dtmf', digit });
export const prompt = (text: string, last = true): Wire =>
  Object.freeze({ type: 'prompt', voicePrompt: text, last });

/** The sentences of a text, one for each piece the platform reports. */
export const sentencesOf = (text: string): string[] => text.split(/(?<=[.?!])\s+/u);

/** The messages of a stretch that plays these lines and ends by itself. */
export const playedOut = (...texts: readonly string[]): Wire[] => [
  SPEECH_ON,
  ...texts.flatMap(sentencesOf).map(piece),
  SPEECH_OFF,
];

/** The messages after which speech has been cut off: what follows a key or the caller's voice. */
export const cutOff = (part = 'Ask the'): Wire[] => [SPEECH_OFF, piece(part), INTERRUPT];

/* ------------------------------------------------------------------------------------------ *
 * Three live calls
 * ------------------------------------------------------------------------------------------ */

/**
 * What was sent and what came back on one live call, in the order the server saw it: the time in
 * milliseconds since the first line was sent, and then
 * - `send a`: the socket took line a;
 * - `on a b`, `off`: the call began to speak, with lines a and b, or stopped; `piece`: a piece was
 *   reported as played;
 * - `caller on`, `caller off`: the caller began to speak, or stopped; `prompt`: a final prompt;
 * - `key`, `interrupt`.
 * Only names, order and times are those of the call. Its log held no values: that the events said `on`
 * and `off` is taken from later calls.
 */
export interface ObservedCall {
  readonly name: string;
  readonly steps: readonly string[];
}

export const OBSERVED_CALLS = {
  /** The caller spoke before the audio of three lines began, and pressed keys in silence. */
  first: {
    name: 'the first call',
    steps: [
      '0 send a',
      '849 on a',
      '2643 piece',
      '5802 piece',
      '8084 piece',
      '11203 piece',
      '12702 piece',
      '12703 off',
      '12725 caller on',
      '12727 caller off',
      '12728 prompt',
      '15850 send b',
      '15854 send c',
      '15855 send d',
      '16044 caller on',
      '16046 interrupt',
      '17876 caller off',
      '17877 prompt',
      '19387 send e',
      '19652 on e',
      '20909 piece',
      '22023 piece',
      '23943 piece',
      '23943 off',
      '27162 key',
      '27165 send f',
      '27166 send g',
      '27490 on f g',
      '30922 piece',
      '32043 piece',
      '33403 piece',
      '34523 piece',
      '36444 piece',
      '36444 off',
      '39371 caller on',
      '41158 caller off',
      '41159 prompt',
      '42522 key',
      '43279 send h',
      '43280 send i',
      '43574 on h i',
      '45943 piece',
      '46923 piece',
      '48183 piece',
      '49303 piece',
      '51226 piece',
      '51226 off',
      '60846 send j',
      '60847 send k',
      '61115 on j k',
      '62543 piece',
      '63584 piece',
      '65443 piece',
      '65444 off',
    ],
  },
  /** Keys and the caller's voice cut the speech off, and the call ended while a line played. */
  second: {
    name: 'the second call',
    steps: [
      '0 send a',
      '985 on a',
      '2785 piece',
      '4684 key',
      '4692 off',
      '4695 send b',
      '4695 send c',
      '4696 piece',
      '4698 interrupt',
      '4989 on b c d',
      '8107 piece',
      '9505 piece',
      '9701 send d',
      '10625 piece',
      '10885 key',
      '10887 send e',
      '10888 send f',
      '10890 off',
      '10891 piece',
      '10892 interrupt',
      '11194 on e f',
      '14625 piece',
      '15209 caller on',
      '15210 off',
      '15210 piece',
      '15210 interrupt',
      '16110 caller off',
      '16110 prompt',
      '17307 caller on',
      '17614 send g',
      '17691 interrupt',
      '18068 caller off',
      '18070 prompt',
      '19577 send h',
      '19870 on h',
      '22489 piece',
      '27329 piece',
      '27329 off',
      '46573 caller on',
      '47219 caller off',
      '47220 prompt',
      '49719 send i',
      '49732 send j',
      '49974 on i j',
      '50725 piece',
    ],
  },
  /** Keys cut the speech off, and the caller spoke over it while speech interpretation was paused. */
  third: {
    name: 'the third call',
    steps: [
      '0 send a',
      '917 on a',
      '2733 piece',
      '5356 key',
      '5358 off',
      '5360 send b',
      '5362 send c',
      '5363 piece',
      '5363 interrupt',
      '5677 on b c',
      '8788 piece',
      '10158 key',
      '10160 off',
      '10162 send d',
      '10163 send e',
      '10164 piece',
      '10165 interrupt',
      '10430 on d e f',
      '11467 piece',
      '14212 piece',
      '15169 send f',
      '15249 piece',
      '16368 piece',
      '17687 piece',
      '18812 piece',
      '20417 key',
      '20419 off',
      '20420 piece',
      '20421 interrupt',
      '20423 send g',
      '20676 on g',
      '21648 piece',
      '21649 off',
      '23778 key',
      '23782 send h',
      '23783 send i',
      '24053 on h i',
      '25029 piece',
      '27122 caller on',
      '27122 caller off',
      '27123 prompt',
      '27769 piece',
      '28744 caller on',
      '28747 caller off',
      '28747 prompt',
      '28808 piece',
      '29928 piece',
      '31248 piece',
      '31441 caller on',
      '32003 caller off',
      '32004 prompt',
      '32368 piece',
      '34289 piece',
      '34290 off',
      '35698 caller on',
      '36506 caller off',
      '36506 prompt',
      '38543 caller on',
      '39092 caller off',
      '39092 prompt',
      '42397 key',
      '42401 send j',
      '42401 send k',
      '42702 on j k',
      '46129 piece',
      '47249 piece',
      '48608 piece',
      '49728 piece',
      '50377 key',
      '50379 off',
      '50379 piece',
      '50380 interrupt',
      '50380 send l',
      '50644 on l',
      '51609 piece',
      '51609 off',
    ],
  },
} as const satisfies Record<string, ObservedCall>;

/** One step of a live call as a test plays it: a line the socket takes, or a message. */
export type PlayedStep =
  | { readonly at: number; readonly send: readonly [id: string, text: string] }
  | { readonly at: number; readonly hear: Wire };

/** The made-up words of a line of a live call. No two lines have the same. */
const wordsOf = (line: string): string =>
  `This is line ${line}, made up for a test. It has two sentences of plain words.`;

/** A text in so many parts, one after another, of about the same number of words. */
function partsOf(text: string, count: number): string[] {
  const words = text.split(' ');
  const from = (part: number): number => Math.floor((part * words.length) / count);
  return Array.from({ length: count }, (_, part) =>
    words.slice(from(part), from(part + 1)).join(' '),
  );
}

/**
 * A live call with made-up texts. The pieces of a stretch that ended by itself are together all its
 * lines; those of one that was cut off, or never ended, are all but the last part of them.
 */
export function playedSteps(call: ObservedCall): readonly PlayedStep[] {
  const steps = call.steps.map((step) => {
    const [at = '', ...what] = step.split(' ');
    return { at: Number(at), what: what.join(' ') };
  });
  /** The pieces of the stretch that opens at this step. */
  const piecesFrom = (index: number, lines: readonly string[]): string[] => {
    const next = steps.findIndex(({ what }, later) => later > index && what.startsWith('on '));
    const messages = steps
      .slice(index, next === -1 ? undefined : next)
      .map(({ what }) => what)
      .filter((what) => !what.startsWith('send '));
    const count = messages.filter((what) => what === 'piece').length;
    const endedByItself = messages[messages.indexOf('off') - 1] === 'piece';
    return partsOf(lines.map(wordsOf).join(' '), endedByItself ? count : count + 1).slice(0, count);
  };
  let pieces: string[] = [];
  return steps.map(({ at, what }, index): PlayedStep => {
    const [first = '', ...lines] = what.split(' ');
    if (first === 'send') {
      const [line = ''] = lines;
      return { at, send: [`u${line}`, wordsOf(line)] };
    }
    if (first === 'on') pieces = piecesFrom(index, lines);
    const messages: Readonly<Record<string, () => Wire>> = {
      on: () => SPEECH_ON,
      off: () => SPEECH_OFF,
      piece: () => piece(pieces.shift() ?? ''),
      caller: () => (lines[0] === 'on' ? CALLER_ON : CALLER_OFF),
      prompt: () => prompt('made up'),
      key: () => keyPress(),
      interrupt: () => INTERRUPT,
    };
    const hear = messages[first]?.();
    if (hear === undefined) throw new Error(`unknown step ${what}`);
    return { at, hear };
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The sequences in the fixtures
 * ------------------------------------------------------------------------------------------ */

/** A sequence of `fixtures/relay/speech/`, with what the server must make of it. */
export interface FixtureSequence {
  /** The file's name without its ending. */
  readonly name: string;
  /** What in it was seen on live calls, and what is assumed or made up. */
  readonly note: string;
  readonly steps: readonly PlayedStep[];
  /** The playback answer about each line, once the sequence is over. */
  readonly answers: Readonly<Record<string, PlaybackAnswer>>;
  /** The lines its `interrupt` is about, when a key cut them off; null when it has none. */
  readonly interruptIsAbout: readonly string[] | 'anything' | null;
  /** When the caller began to speak, by the sequence's own clock; null when that is not known. */
  readonly callerBeganAt: number | null;
}

const SPEECH_FIXTURES = new URL('../../../../../../fixtures/relay/speech/', import.meta.url);

/** Every sequence in the fixtures, by name. */
export function fixtureSequences(): readonly FixtureSequence[] {
  return readdirSync(SPEECH_FIXTURES)
    .map((file) => file.replace(/\.json$/u, ''))
    .sort()
    .map((name) => {
      const { note, steps, answers, interruptIsAbout, callerBeganAt } = JSON.parse(
        readFileSync(new URL(`${name}.json`, SPEECH_FIXTURES), 'utf8'),
      ) as Omit<FixtureSequence, 'name' | 'steps'> & {
        readonly steps: readonly {
          readonly at: number;
          readonly sent?: { readonly line: string; readonly text: string };
          readonly received?: Wire;
        }[];
      };
      return {
        name,
        note,
        steps: steps.map(({ at, sent, received }): PlayedStep => {
          if (sent !== undefined) return { at, send: [sent.line, sent.text] };
          if (received !== undefined) return { at, hear: received };
          throw new Error(`${name} has a step that says nothing`);
        }),
        answers,
        interruptIsAbout,
        callerBeganAt,
      };
    });
}

/* ------------------------------------------------------------------------------------------ *
 * A tracker to test
 * ------------------------------------------------------------------------------------------ */

/** An inbound message as the socket would hand it over, parsed from a wire frame. */
export function inbound(wire: Wire): RelayCallMessage {
  const message = relayMessages.parseInbound(JSON.stringify(wire));
  if (message.type === 'setup') throw new Error('not a call message');
  return message;
}

export function sentLine(id: string, text: string, sentAt = 0): SentUtterance {
  return { id: id as UtteranceId, priority: 'answer', text, sentAt };
}

/** The event tracker of one call, with a clock that stands still until a test moves it. */
export interface TrackedCall {
  readonly tracker: EventPlaybackTracker;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  /** Every change a listener was told of, as `<line> <answer>`. */
  readonly told: readonly string[];
  /** The socket takes lines, each given as its ID and its text. */
  send(...lines: readonly (readonly [id: string, text: string])[]): void;
  /** Messages arrive, one after another. */
  hear(...wires: readonly Wire[]): void;
  answers(...ids: readonly string[]): PlaybackAnswer[];
  /** The log's lines about judged speech, as `<line sent last> <answer> <reason>`. */
  judged(): string[];
  /** Its lines about answers taken back, in the same form. */
  takenBack(): string[];
}

export function trackedCall(startMs = 1_000_000): TrackedCall {
  const scheduler = createFakeScheduler(startMs);
  const capture = createLineCapture();
  const tracker = createEventPlaybackTracker({
    clock: scheduler,
    logger: createLogger({ destination: capture.destination }),
  });
  const told: string[] = [];
  tracker.onChange((id) => told.push(`${id} ${tracker.answer(id)}`));
  const logged = (name: string): string[] =>
    capture
      .records()
      .filter(({ event }) => event === name)
      .map(({ sentId, answer, reason }) => [sentId, answer, reason].map(String).join(' '));
  return {
    tracker,
    scheduler,
    capture,
    told,
    send(...lines) {
      for (const [id, text] of lines) {
        tracker.utteranceSent(sentLine(id, text, scheduler.now()));
      }
    },
    hear(...wires) {
      for (const wire of wires) tracker.observe(inbound(wire));
    },
    answers: (...ids) => ids.map((id) => tracker.answer(id as UtteranceId)),
    judged: () => logged('playbackJudged'),
    takenBack: () => logged('playbackTakenBack'),
  };
}
