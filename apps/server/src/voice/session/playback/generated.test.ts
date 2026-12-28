import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLogger } from '../../../logging/index.js';
import type { RelayCallMessage } from '../../twilio/types.js';
import type { UtteranceId } from '../types.js';
import { createEventPlaybackTracker } from './index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  keyPress,
  piece,
  prompt,
  sentLine,
  sentencesOf,
  type Wire,
} from './test-support.js';

/*
 * The event tracker over generated calls. A small model of the platform plays the lines it is sent
 * in the orders that live calls have shown, and knows what the caller has heard. Then one message of
 * each call is taken out, given twice, put after the next one or altered, for every message and every
 * way in turn. Whatever that does to the other answers, a line may only be `finished` when
 * - the caller had heard it to its end by then, and
 * - the messages that led to the answer show a stretch that ended by itself with it;
 * and it stays so exactly as long as nothing out of place follows, until the next stretch opens.
 * The lines have few and short words, so that many of them share their words or a part of them.
 */

/** A small deterministic generator, so that a failing run can be repeated from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

type Step = { readonly send: readonly [id: string, text: string] } | { readonly hear: Wire };

interface Story {
  readonly steps: readonly Step[];
  /** For each line the caller heard to its end: the step by which they had. */
  readonly heardBy: ReadonlyMap<string, number>;
  /** What the unchanged call shows about each line. */
  readonly answers: Readonly<Record<string, string>>;
}

const SCENES = ['end', 'end', 'spokenOver', 'joined', 'key', 'voice', 'beforeAudio'] as const;
const WORDS = ['tea', 'rice', 'milk', 'one'];

/** A call of a few stretches, played as the platform plays them. */
function story(seed: number): Story {
  const random = seeded(seed);
  const below = (count: number): number => Math.floor(random() * count);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)] as T;
  const steps: Step[] = [];
  const heardBy = new Map<string, number>();
  const answers: Record<string, string> = {};
  const texts: string[] = [];
  let count = 0;

  const newText = (): string => {
    if (texts.length > 0 && random() < 0.4) return pick(texts);
    const sentence = (): string =>
      `${Array.from({ length: 1 + below(3) }, () => pick(WORDS)).join(' ')}.`;
    return Array.from({ length: 1 + below(3) }, sentence).join(' ');
  };
  const send = (): readonly [string, string] => {
    count += 1;
    const line = [`u${'abcdefghijklmnopqrstuvwxyz'[count % 26] ?? ''}${count}`, newText()] as const;
    texts.push(line[1]);
    steps.push({ send: line });
    return line;
  };
  const hear = (...wires: readonly Wire[]): void => {
    for (const wire of wires) steps.push({ hear: wire });
  };
  const speaks = (): void => hear(CALLER_ON, CALLER_OFF, prompt('made up'));

  let lines: (readonly [string, string])[] = [];
  for (let scene = 0; scene < 5; scene += 1) {
    if (lines.length === 0) {
      // Silence: a key and the caller's speech mean nothing for what is said later.
      if (random() < 0.3) hear(keyPress());
      if (random() < 0.3) speaks();
      lines = Array.from({ length: 1 + below(2) }, send);
    }
    // The last scene plays whatever is left to its end.
    const kind = scene === 4 ? 'end' : pick(SCENES);
    if (kind === 'beforeAudio') {
      hear(CALLER_ON, INTERRUPT, CALLER_OFF, prompt('made up'));
      for (const [id] of lines) answers[id] = 'interrupted';
      lines = [];
      continue;
    }
    const pieces = lines.flatMap(([id, text]) => {
      const sentences = sentencesOf(text);
      return sentences.map((words, index) => ({
        words,
        ends: index === sentences.length - 1 ? id : null,
      }));
    });
    const whole = kind !== 'key' && kind !== 'voice';
    const until = whole ? pieces.length : below(pieces.length + 1);
    const over = below(pieces.length);
    const join = below(pieces.length);
    hear(SPEECH_ON);
    for (let index = 0; index < (whole ? pieces.length : until); index += 1) {
      if (kind === 'spokenOver' && index === over) speaks();
      if (kind === 'joined' && index === join) {
        const line = send();
        lines.push(line);
        const sentences = sentencesOf(line[1]);
        pieces.push(
          ...sentences.map((words, at) => ({
            words,
            ends: at === sentences.length - 1 ? line[0] : null,
          })),
        );
      }
      const played = pieces[index];
      if (played === undefined) throw new Error('no piece to play');
      hear(piece(played.words));
      if (played.ends !== null) heardBy.set(played.ends, steps.length - 1);
    }
    for (const [id] of lines) answers[id] = whole ? 'finished' : 'interrupted';
    lines = [];
    if (whole) {
      hear(SPEECH_OFF);
      continue;
    }
    // Cut off: a part of the next piece, and what the server sends in answer to a key.
    const part = (pieces[until]?.words ?? '').split(' ').slice(0, -1).join(' ');
    const after = [SPEECH_OFF, piece(part), INTERRUPT];
    if (kind === 'voice') {
      hear(CALLER_ON, ...after, CALLER_OFF, prompt('made up'));
      continue;
    }
    hear(keyPress());
    const sentBefore = below(after.length + 1);
    hear(...after.slice(0, sentBefore));
    lines = Array.from({ length: 1 + below(2) }, send);
    hear(...after.slice(sentBefore));
  }
  return { steps, heardBy, answers };
}

/** The other forms a message is given. */
function altered(wire: Wire): readonly Wire[] {
  const { type, name, value } = wire;
  const always: Wire[] = [{ ...wire, more: 1 }, { type: 'other' }, PLATFORM_ERROR];
  if (type === 'interrupt') return [...always, keyPress(), SPEECH_OFF];
  if (type === 'dtmf') return [...always, INTERRUPT, prompt('made up')];
  if (type === 'prompt') return [...always, prompt('made up', false), INTERRUPT];
  if (name === 'tokensPlayed') {
    const text = String(value);
    return [
      ...always,
      piece(`${text} ${text}`),
      piece(text.split(' ').slice(0, -1).join(' ')),
      piece(''),
      piece(text.replace('tea', 'milk')),
      { type, name, value: 1 },
      { type, name },
    ];
  }
  return [
    ...always,
    { type, name, value: value === 'on' ? 'off' : 'on' },
    { type, name, value: String(value).toUpperCase() },
    { type, name, value: value === 'on' },
    { type, name: name === 'agentSpeaking' ? 'clientSpeaking' : 'agentSpeaking', value },
    { type, name },
  ];
}

interface PlacedStep {
  readonly step: Step;
  /** Its place in the unchanged call, which says how much the caller has heard by it. */
  readonly place: number;
}

/** Every call that differs from this one in one message. */
function* changed(steps: readonly Step[]): Generator<{ how: string; steps: PlacedStep[] }> {
  const placed = steps.map((step, place) => ({ step, place }));
  for (const [index, step] of steps.entries()) {
    if (!('hear' in step)) continue;
    const before = placed.slice(0, index);
    const own = { step, place: index };
    const after = placed.slice(index + 1);
    const [next, ...later] = after;
    yield { how: `message ${index} taken out`, steps: [...before, ...after] };
    yield { how: `message ${index} twice`, steps: [...before, own, own, ...after] };
    if (next !== undefined) {
      yield { how: `message ${index} after the next`, steps: [...before, next, own, ...later] };
    }
    for (const wire of altered(step.hear)) {
      yield {
        how: `message ${index} as ${JSON.stringify(wire)}`,
        steps: [...before, { step: { hear: wire }, place: index }, ...after],
      };
    }
  }
}

const parsed = new WeakMap<Wire, RelayCallMessage>();
/** The message a wire frame is parsed into, parsed once. */
function messageOf(wire: Wire): RelayCallMessage {
  const message = parsed.get(wire) ?? inbound(wire);
  parsed.set(wire, message);
  return message;
}

interface Run {
  readonly answers: Readonly<Record<string, string>>;
  /** For each finished line: how far the call was, in steps taken and in what had been heard. */
  readonly finished: readonly { id: string; taken: number; place: number }[];
}

/** What the tracker logs is tested elsewhere. */
const QUIET = createLogger({ destination: { write: () => undefined } });

function run(steps: readonly PlacedStep[]): Run {
  const tracker = createEventPlaybackTracker({ clock: createFakeScheduler(0), logger: QUIET });
  const finished: { id: string; taken: number; place: number }[] = [];
  const ids: string[] = [];
  let taken = 0;
  let place = 0;
  tracker.onChange((id) => {
    if (tracker.answer(id) === 'finished') finished.push({ id, taken, place });
  });
  for (const [index, { step, place: own }] of steps.entries()) {
    taken = index;
    place = Math.max(place, own);
    if ('send' in step) {
      ids.push(step.send[0]);
      tracker.utteranceSent(sentLine(...step.send));
    } else {
      tracker.observe(messageOf(step.hear));
    }
  }
  return {
    answers: Object.fromEntries(ids.map((id) => [id, tracker.answer(id as UtteranceId)])),
    finished,
  };
}

const same = (left: Wire, right: Wire): boolean =>
  left === right || (left.name === right.name && JSON.stringify(left) === JSON.stringify(right));
const isPiece = (wire: Wire): boolean =>
  wire.name === 'tokensPlayed' &&
  typeof wire.value === 'string' &&
  Object.keys(wire).join() === 'type,name,value';

/**
 * Whether the messages up to a step show a stretch that ended by itself with this line, read
 * backwards from that step: a closing event, directly before it a piece, and back to the opening
 * event nothing but pieces and what the caller said; and the pieces end with the line's words and
 * those of every line sent after it.
 */
function showsItsEnd(steps: readonly PlacedStep[], id: string, taken: number): boolean {
  const until = steps.slice(0, taken + 1).map(({ step }) => step);
  const wires = until.flatMap((step) => ('hear' in step ? [step.hear] : []));
  const closing = wires.pop();
  if (closing === undefined || !same(closing, SPEECH_OFF)) return false;
  if (!isPiece(wires.at(-1) ?? {})) return false;
  const heard: string[] = [];
  for (let wire = wires.pop(); !same(wire ?? {}, SPEECH_ON); wire = wires.pop()) {
    if (wire === undefined) return false;
    if (isPiece(wire)) heard.unshift(String(wire.value));
    else if (wire.type !== 'prompt' && !same(wire, CALLER_ON) && !same(wire, CALLER_OFF))
      return false;
  }
  const sent = until.flatMap((step) => ('send' in step ? [step.send] : []));
  const lines = sent.slice(sent.findIndex(([line]) => line === id)).map(([, text]) => text);
  const flat = (parts: readonly string[]): string =>
    parts.join(' ').split(' ').filter(Boolean).join(' ');
  return flat(heard).endsWith(flat(lines));
}

/**
 * Whether the end that a closing event showed still stands when the call is over, read forwards from
 * that step: until a stretch opens with a line sent since, there may only be what the caller did, and
 * an `interrupt` that the caller's voice gave such a line before it opened.
 */
function stands(steps: readonly PlacedStep[], taken: number): boolean {
  let callerSpeaks = false;
  /** The lines sent since that have not opened: none, some, or some and then a key. */
  let waiting: 'none' | 'lines' | 'linesAndKey' = 'none';
  for (const [index, { step }] of steps.entries()) {
    const since = index > taken;
    if ('send' in step) {
      if (since && waiting === 'none') waiting = 'lines';
      continue;
    }
    const wire = step.hear;
    const fields = Object.keys(wire).join();
    if (wire.type === 'info' && wire.name === 'clientSpeaking') {
      callerSpeaks = same(wire, CALLER_ON);
    } else if (fields === 'type,voicePrompt,last') {
      if (wire.last === true) callerSpeaks = false;
    } else if (fields === 'type,digit') {
      if (waiting !== 'none') waiting = 'linesAndKey';
    } else if (since) {
      if (same(wire, SPEECH_ON) && waiting !== 'none') return true;
      if (!same(wire, INTERRUPT) || waiting !== 'lines' || !callerSpeaks) return false;
      waiting = 'none';
    }
  }
  return true;
}

const SEEDS = Array.from({ length: 12 }, (_, index) => index + 1);
/** A line with words of its own, played to its end, after whatever happened before. */
const LATER: readonly Step[] = [
  { send: ['later', 'Something else entirely. It has words of its own.'] },
  { hear: SPEECH_ON },
  { hear: piece('Something else entirely.') },
  { hear: piece('It has words of its own.') },
  { hear: SPEECH_OFF },
];

describe('[T06] event tracker: generated calls', () => {
  it('[T06] a call in the orders live calls have shown gives every line the answer that is true of it', () => {
    const seen = new Set<string>();
    for (const seed of SEEDS) {
      const { steps, answers } = story(seed);
      const placed = steps.map((step, place) => ({ step, place }));
      expect(run(placed).answers, `seed ${seed}`).toEqual(answers);
      for (const answer of Object.values(answers)) seen.add(answer);
    }
    expect([...seen].sort()).toEqual(['finished', 'interrupted']);
  });

  it('[T06] with any one message missing, repeated, late or altered, no line is finished that the caller had not heard to its end, none stays so when something out of place follows, and the next line that is played is judged as ever', () => {
    let calls = 0;
    let finished = 0;
    let takenBack = 0;
    let lost = 0;
    for (const seed of SEEDS) {
      const { steps, heardBy, answers } = story(seed);
      for (const change of changed(steps)) {
        const all = [
          ...change.steps,
          ...LATER.map((step, index) => ({ step, place: steps.length + index })),
        ];
        const result = run(all);
        calls += 1;
        for (const { id, taken, place } of result.finished) {
          if (id === 'later') continue;
          finished += 1;
          const by = heardBy.get(id);
          const where = `seed ${seed}, ${change.how}, line ${id}`;
          if (by === undefined || by > place) throw new Error(`${where}: not heard to its end`);
          if (!showsItsEnd(all, id, taken)) throw new Error(`${where}: no undisturbed end`);
          const kept = result.answers[id] === 'finished';
          if (!kept) takenBack += 1;
          if (kept !== stands(all, taken)) throw new Error(`${where}: kept is ${String(kept)}`);
        }
        for (const [id, answer] of Object.entries(answers)) {
          if (answer === 'finished' && result.answers[id] !== 'finished') lost += 1;
        }
        if (result.answers.later !== 'finished') {
          throw new Error(`seed ${seed}, ${change.how}: the line after it is not finished`);
        }
      }
    }
    // The changes did reach the tracker: many lines lost their answer, some of them after they had
    // it, and many more kept it.
    expect(calls).toBeGreaterThan(3_000);
    expect(lost).toBeGreaterThan(1_000);
    expect(takenBack).toBeGreaterThan(200);
    expect(finished).toBeGreaterThan(lost);
  }, 20_000);

  it('[T06] with a key before any message of a call, no line of the stretch it came in is finished', () => {
    for (const seed of SEEDS) {
      const { steps } = story(seed);
      const placed = steps.map((step, place) => ({ step, place }));
      for (const [index, step] of steps.entries()) {
        if (!('hear' in step)) continue;
        const withKey = [
          ...placed.slice(0, index),
          { step: { hear: keyPress('1') }, place: index },
          ...placed.slice(index),
        ];
        const result = run(withKey);
        for (const { id, taken } of result.finished) {
          // Read backwards from the answer, no key stands before the opening of the stretch.
          expect(showsItsEnd(withKey, id, taken), `seed ${seed}, key at ${index}, ${id}`).toBe(
            true,
          );
        }
      }
    }
  });
});
