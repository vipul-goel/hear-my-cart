import { describe, expect, it } from 'vitest';

import { KEYPAD_CHARACTER } from '../../../logging/index.js';
import type { UtteranceId } from '../types.js';
import { PLAYBACK_REASONS } from './index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  playedOut,
  prompt,
  sentencesOf,
  trackedCall,
  type TrackedCall,
  type Wire,
} from './test-support.js';

/*
 * The event tracker over the orders of messages that live calls have shown, and over the same
 * messages with something out of place (docs/FEATURES.md, sections 6.5 and 6.7; docs/TEST_PLAN.md,
 * T06). A line that is `finished` lets the next key count as consent, so every test here that ends
 * in `unknown` is one in which the caller may not have heard the whole line.
 */

const ANSWER = 'Your total is ninety rupees. There are two items.';
const READBACK =
  'Ask the cashier to change two packets to one? Nothing was sent yet. Press 1 after the prompt.';
const UNCERTAIN = 'I could not tell that you heard all of it. Nothing was sent.';
/** The pieces the readback is reported in. */
const [FIRST = '', SECOND = '', THIRD = ''] = sentencesOf(READBACK);

const steady = (call: TrackedCall, id: string, answer: string): void =>
  expect(call.answers(id)).toEqual([answer]);

describe('[T06] event tracker: a stretch of speech that ends by itself', () => {
  it('[T06] a line is unknown while it waits and plays, and finished exactly at the event that closes the stretch', () => {
    const call = trackedCall();
    steady(call, 'ua', 'unknown');
    call.send(['ua', READBACK]);
    steady(call, 'ua', 'unknown');
    const events = playedOut(READBACK);
    for (const event of events.slice(0, -1)) {
      call.hear(event);
      steady(call, 'ua', 'unknown');
      expect(call.told).toEqual([]);
    }
    call.hear(SPEECH_OFF);
    steady(call, 'ua', 'finished');
    expect(call.told).toEqual(['ua finished']);
    expect(call.judged()).toEqual(['ua finished played']);
  });

  it('[T06] lines sent close together play as one stretch and finish together; whoever is told of the first finds the answer for all of them', () => {
    const call = trackedCall();
    const seen: string[][] = [];
    call.tracker.onChange(() => seen.push(call.answers('ua', 'ub', 'uc')));
    call.send(['ua', ANSWER], ['ub', UNCERTAIN], ['uc', READBACK]);
    const events = playedOut(ANSWER, UNCERTAIN, READBACK);
    call.hear(...events.slice(0, -1));
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'unknown', 'unknown']);
    call.hear(SPEECH_OFF);
    expect(call.told).toEqual(['ua finished', 'ub finished', 'uc finished']);
    expect(seen).toEqual(Array.from({ length: 3 }, () => ['finished', 'finished', 'finished']));
    // One log line for the stretch, with the line sent last.
    expect(call.judged()).toEqual(['uc finished played']);
  });

  it('[T06] a line sent while another one plays is played in the same stretch and finishes with it, and not before it has been played itself', () => {
    const call = trackedCall();
    call.send(['ua', ANSWER]);
    const [one = '', two = ''] = sentencesOf(ANSWER);
    call.hear(SPEECH_ON, piece(one));
    call.send(['ub', READBACK]);
    call.hear(piece(two), piece(FIRST), piece(SECOND));
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
    call.hear(piece(THIRD), SPEECH_OFF);
    expect(call.answers('ua', 'ub')).toEqual(['finished', 'finished']);
  });

  it('[T06] a line on its way when the stretch closes was not played in it: neither line is finished, and a later one is judged by its own stretch', () => {
    const call = trackedCall();
    call.send(['ua', ANSWER]);
    call.hear(...playedOut(ANSWER).slice(0, -1));
    call.send(['ub', READBACK]);
    call.hear(SPEECH_OFF);
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
    expect(call.judged()).toEqual(['ub unknown textShorter']);
    // It is played now, and stays unknown: its stretch did not show it from the opening on.
    call.hear(...playedOut(READBACK));
    expect(call.answers('ub')).toEqual(['unknown']);
    call.send(['uc', READBACK]);
    call.hear(...playedOut(READBACK));
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'unknown', 'finished']);
  });

  it.each([
    { name: 'two sentences in one piece', pieces: [`${FIRST} ${SECOND}`, THIRD] },
    { name: 'the whole line in one piece', pieces: [READBACK] },
    { name: 'pieces that end in the middle of a sentence', pieces: READBACK.split(' ') },
    {
      name: 'other white space around the pieces and inside them',
      pieces: [`  ${FIRST}\n`, SECOND.replaceAll(' ', '\t '), ` ${THIRD}  `],
    },
    { name: 'an empty piece among them', pieces: [FIRST, '', SECOND, THIRD] },
  ])('[T06] the texts are compared as a whole, and white space is no difference: $name', (form) => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(SPEECH_ON, ...form.pieces.map(piece), SPEECH_OFF);
    steady(call, 'ua', 'finished');
  });

  it('[T06] on a paused call the caller’s speech goes over the line and does not cut it off: the line finishes', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(
      SPEECH_ON,
      piece(FIRST),
      CALLER_ON,
      CALLER_OFF,
      prompt('is that all'),
      piece(SECOND),
      prompt('one', false),
      CALLER_ON,
      piece(THIRD),
      SPEECH_OFF,
    );
    steady(call, 'ua', 'finished');
  });

  it('[T06] a line is judged once: the same stretch again takes its answer back, and neither that, a cut-off nor a second report of the send gives it a new one', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(...playedOut(READBACK));
    steady(call, 'ua', 'finished');
    call.hear(...playedOut(READBACK), SPEECH_ON, keyPress(), ...cutOff());
    call.send(['ua', READBACK]);
    call.hear(...playedOut(READBACK));
    steady(call, 'ua', 'unknown');
    expect(call.told).toEqual(['ua finished', 'ua unknown']);
    expect(call.judged()).toEqual(['ua finished played']);
    expect(call.takenBack()).toEqual(['ua unknown order']);
  });
});

describe('[T06] event tracker: speech that is cut off', () => {
  /** Where the lines that answer the key are sent, among the messages that follow the key. */
  const SENT = [
    { name: 'before the closing event', at: 0 },
    { name: 'after the closing event', at: 1 },
    { name: 'after the last piece', at: 2 },
    { name: 'after the interrupt', at: 3 },
  ];

  it.each(SENT)(
    '[T06] by a key, with the answer to the key sent $name: the old lines are interrupted, the new ones are not, and they finish in the next stretch',
    ({ at }) => {
      const call = trackedCall();
      call.send(['ua', ANSWER], ['ub', READBACK]);
      call.hear(...playedOut(ANSWER, FIRST).slice(0, -1), keyPress('1'));
      expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
      const after = cutOff('Nothing was');
      call.hear(...after.slice(0, at));
      call.send(['uc', UNCERTAIN], ['ud', READBACK]);
      call.hear(...after.slice(at));
      const all = ['ua', 'ub', 'uc', 'ud'];
      expect(call.answers(...all)).toEqual(['interrupted', 'interrupted', 'unknown', 'unknown']);
      expect(call.told).toEqual(['ua interrupted', 'ub interrupted']);
      expect(call.judged()).toEqual(['ub interrupted cutOff']);
      call.hear(...playedOut(UNCERTAIN, READBACK));
      expect(call.answers(...all)).toEqual(['interrupted', 'interrupted', 'finished', 'finished']);
    },
  );

  it('[T06] by a key at the end of a sentence, so that one more piece comes before the closing event', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(SPEECH_ON, piece(FIRST), keyPress('1'));
    call.send(['ub', READBACK]);
    call.hear(piece(SECOND), ...cutOff('Press'));
    expect(call.answers('ua', 'ub')).toEqual(['interrupted', 'unknown']);
    call.hear(...playedOut(READBACK));
    expect(call.answers('ua', 'ub')).toEqual(['interrupted', 'finished']);
  });

  it('[T06] by a key when every word had been played: interrupted, not finished', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(...playedOut(READBACK).slice(0, -1), keyPress('1'), ...cutOff(''));
    steady(call, 'ua', 'interrupted');
  });

  it('[T06] by the caller’s voice: what was sent before is interrupted, and what is sent later finishes', () => {
    const call = trackedCall();
    call.send(['ua', ANSWER], ['ub', READBACK]);
    call.hear(SPEECH_ON, piece('Your total is ninety rupees.'), CALLER_ON, ...cutOff('There'));
    expect(call.answers('ua', 'ub')).toEqual(['interrupted', 'interrupted']);
    call.hear(CALLER_OFF, prompt('what is the total'));
    call.send(['uc', READBACK]);
    call.hear(...playedOut(READBACK));
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['interrupted', 'interrupted', 'finished']);
  });

  it('[T06] by the caller’s voice before any audio: an interrupt alone while the caller speaks, and the next reading of the same words finishes', () => {
    const call = trackedCall();
    call.send(['ua', ANSWER], ['ub', READBACK]);
    call.hear(CALLER_ON, INTERRUPT);
    expect(call.answers('ua', 'ub')).toEqual(['interrupted', 'interrupted']);
    expect(call.judged()).toEqual(['ub interrupted cutBeforeAudio']);
    call.hear(CALLER_OFF, prompt('one more thing'));
    call.send(['uc', READBACK]);
    call.hear(...playedOut(READBACK));
    steady(call, 'uc', 'finished');
  });

  it.each([
    { name: 'when nobody is known to speak', before: [] },
    { name: 'once the caller has stopped speaking', before: [CALLER_ON, CALLER_OFF] },
    {
      name: 'once what the caller said has come as a final prompt',
      before: [CALLER_ON, prompt('hello')],
    },
  ])('[T06] an interrupt before any audio $name is no evidence of a cut-off', ({ before }) => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(...before, INTERRUPT);
    steady(call, 'ua', 'unknown');
    expect(call.judged()).toEqual(['ua unknown interrupt']);
    // It may have been played after all: that is no evidence either way.
    call.hear(...playedOut(READBACK));
    steady(call, 'ua', 'unknown');
    expect(call.told).toEqual([]);
  });

  it('[T06] an interrupt before any audio, with a key among the lines that wait: it cannot be told which of them it is about', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(keyPress('1'));
    call.send(['ub', READBACK]);
    call.hear(CALLER_ON, INTERRUPT);
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
  });

  it('[T06] a stretch cut off as it opens, with a key among the lines that waited for it: the line sent after the key may still be to come', () => {
    const call = trackedCall();
    call.send(['ua', ANSWER]);
    call.hear(keyPress('1'));
    call.send(['ub', READBACK]);
    call.hear(SPEECH_ON, ...cutOff('Your'));
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
    expect(call.judged()).toEqual(['ub unknown key']);
  });

  it('[T06] a key before the stretch opened does not matter once something of the stretch was played', () => {
    for (const end of ['by itself', 'cut off']) {
      const call = trackedCall();
      call.send(['ua', ANSWER]);
      call.hear(keyPress('1'));
      call.send(['ub', READBACK]);
      if (end === 'by itself') {
        call.hear(...playedOut(ANSWER, READBACK));
        expect(call.answers('ua', 'ub'), end).toEqual(['finished', 'finished']);
      } else {
        call.hear(SPEECH_ON, piece('Your total is ninety rupees.'), CALLER_ON, ...cutOff('There'));
        expect(call.answers('ua', 'ub'), end).toEqual(['interrupted', 'interrupted']);
      }
    }
  });

  it.each([
    { name: 'the last piece is missing', after: [SPEECH_OFF, INTERRUPT] },
    { name: 'the interrupt comes first', after: [INTERRUPT, SPEECH_OFF, piece('Ask')] },
    { name: 'two pieces follow', after: [SPEECH_OFF, piece('Ask'), piece('the'), INTERRUPT] },
    { name: 'it closes twice', after: [SPEECH_OFF, SPEECH_OFF, piece('Ask'), INTERRUPT] },
    { name: 'an unknown event is among them', after: [SPEECH_OFF, { type: 'other' }, INTERRUPT] },
  ])(
    '[T06] a cut-off that does not come in its order is none: $name; the answer to the key finishes all the same',
    ({ after }) => {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      call.hear(SPEECH_ON, piece(FIRST), keyPress('1'));
      call.send(['ub', UNCERTAIN], ['uc', READBACK]);
      call.hear(...after);
      expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'unknown', 'unknown']);
      call.hear(...playedOut(UNCERTAIN, READBACK));
      expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'finished', 'finished']);
    },
  );

  it.each([
    { name: 'a piece before the cut has other words', pieces: ['Hello there.'], part: 'Nothing' },
    { name: 'a piece before the cut is missing', pieces: [], part: 'Nothing was' },
    { name: 'the last piece has other words', pieces: [FIRST], part: 'Hello' },
    { name: 'the last piece comes from further on', pieces: [FIRST], part: 'Press 1' },
    {
      name: 'the last piece has more than was sent',
      pieces: [FIRST, SECOND, THIRD],
      part: 'Hello',
    },
  ])(
    '[T06] a cut-off with a text that is no beginning of what was sent is no evidence of one: $name; the answer to the key finishes all the same',
    ({ pieces, part }) => {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      call.hear(SPEECH_ON, ...pieces.map(piece), keyPress('1'));
      call.send(['ub', UNCERTAIN], ['uc', READBACK]);
      call.hear(...cutOff(part));
      expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'unknown', 'unknown']);
      expect(call.told).toEqual([]);
      expect(call.judged()).toEqual([
        `ua unknown ${pieces.length === 3 ? 'textLonger' : 'textDiffers'}`,
      ]);
      call.hear(...playedOut(UNCERTAIN, READBACK));
      expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'finished', 'finished']);
    },
  );

  it.each([
    { name: 'in the middle of a word', part: 'Noth' },
    { name: 'at the end of a sentence', part: SECOND },
    { name: 'with other white space', part: ' Nothing \n was ' },
    { name: 'before any of the sentence was heard', part: '' },
  ])('[T06] a cut-off may come anywhere in a sentence: $name', ({ part }) => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(SPEECH_ON, piece(FIRST), CALLER_ON, ...cutOff(part));
    steady(call, 'ua', 'interrupted');
    expect(call.judged()).toEqual(['ua interrupted cutOff']);
  });
});

describe('[T06] event tracker: a key before the end of the audio', () => {
  const events = playedOut(ANSWER, READBACK);

  it.each(events.map((_, before) => ({ before })))(
    '[T06] a key before event $before of the stretch, which then goes on as if there had been none: no line of it is ever finished unless the key came before it opened',
    ({ before }) => {
      const call = trackedCall();
      call.send(['ua', ANSWER], ['ub', READBACK]);
      call.hear(...events.slice(0, before), keyPress('1'));
      expect(call.answers('ua', 'ub'), 'as the key arrives').toEqual(['unknown', 'unknown']);
      call.hear(...events.slice(before));
      const after = before === 0 ? 'finished' : 'unknown';
      expect(call.answers('ua', 'ub')).toEqual([after, after]);
      call.send(['uc', READBACK]);
      call.hear(...playedOut(READBACK));
      expect(call.answers('ua', 'ub', 'uc')).toEqual([after, after, 'finished']);
    },
  );

  it('[T06] a key between the last piece and the closing event makes the stretch unknown, and one after the closing event finds the line finished', () => {
    const early = trackedCall();
    early.send(['ua', READBACK]);
    early.hear(...playedOut(READBACK).slice(0, -1), keyPress('1'), SPEECH_OFF);
    steady(early, 'ua', 'unknown');
    const late = trackedCall();
    late.send(['ua', READBACK]);
    late.hear(...playedOut(READBACK));
    steady(late, 'ua', 'finished');
    late.hear(keyPress('1'));
    steady(late, 'ua', 'finished');
  });

  it('[T06] a key that does not cut the speech off, so that the answer to it is played in the same stretch: nothing of it is finished, and the answers after it are again in the end', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(SPEECH_ON, piece(FIRST), keyPress('1'));
    call.send(['ub', UNCERTAIN], ['uc', READBACK]);
    call.hear(piece(SECOND), piece(THIRD));
    call.hear(...sentencesOf(`${UNCERTAIN} ${READBACK}`).map(piece), SPEECH_OFF);
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'unknown', 'unknown']);
    for (const [first, second] of [
      ['ud', 'ue'],
      ['uf', 'ug'],
    ] as const) {
      call.send([first, UNCERTAIN], [second, READBACK]);
      call.hear(...playedOut(UNCERTAIN, READBACK));
    }
    expect(call.answers('ud', 'ue', 'uf', 'ug')).toEqual([
      'unknown',
      'unknown',
      'finished',
      'finished',
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Something out of place
 * ------------------------------------------------------------------------------------------ */

interface Fault {
  readonly name: string;
  readonly events: readonly Wire[];
  readonly reason: string;
}

const PIECES = [piece(FIRST), piece(SECOND), piece(THIRD)];
/** The stretch of the readback with other messages in the place of one, or beside it. */
const opening = (...events: readonly Wire[]): Wire[] => [...events, ...PIECES, SPEECH_OFF];
const middle = (...events: readonly Wire[]): Wire[] => [
  SPEECH_ON,
  piece(FIRST),
  ...events,
  piece(THIRD),
  SPEECH_OFF,
];
const closing = (...events: readonly Wire[]): Wire[] => [SPEECH_ON, ...PIECES, ...events];
const inside = (event: Wire): Wire[] => middle(event, piece(SECOND));

/** The forms of an event that are not exactly the one live calls have shown. */
const other = (event: Wire): readonly { name: string; event: Wire; reason: string }[] => [
  { name: 'in capital letters', event: { ...event, value: 'ON' }, reason: 'value' },
  { name: 'with a space', event: { ...event, value: `${String(event.value)} ` }, reason: 'value' },
  { name: 'as true', event: { ...event, value: true }, reason: 'value' },
  { name: 'as a number', event: { ...event, value: 1 }, reason: 'value' },
  { name: 'as nothing', event: { ...event, value: null }, reason: 'value' },
  { name: 'in an object', event: { ...event, value: { state: event.value } }, reason: 'value' },
  { name: 'with one more field', event: { ...event, extra: 1 }, reason: 'fields' },
  { name: 'without its value', event: { type: 'info', name: event.name }, reason: 'fields' },
];

const FAULTS: readonly Fault[] = [
  { name: 'the opening is missing', events: opening(), reason: 'order' },
  { name: 'the opening comes twice', events: opening(SPEECH_ON, SPEECH_ON), reason: 'order' },
  { name: 'the opening is a closing', events: opening(SPEECH_OFF), reason: 'order' },
  {
    name: 'the opening comes after the first piece',
    events: [piece(FIRST), SPEECH_ON, piece(SECOND), piece(THIRD), SPEECH_OFF],
    reason: 'order',
  },
  { name: 'it opens again in the middle', events: inside(SPEECH_ON), reason: 'order' },
  { name: 'it closes in the middle', events: inside(SPEECH_OFF), reason: 'textShorter' },
  { name: 'a piece in the middle is missing', events: middle(), reason: 'textDiffers' },
  {
    name: 'the last piece is missing',
    events: [SPEECH_ON, piece(FIRST), piece(SECOND), SPEECH_OFF],
    reason: 'textShorter',
  },
  { name: 'every piece is missing', events: [SPEECH_ON, SPEECH_OFF], reason: 'order' },
  {
    name: 'every piece is empty',
    events: [SPEECH_ON, piece(''), SPEECH_OFF],
    reason: 'textShorter',
  },
  {
    name: 'a piece comes twice',
    events: middle(piece(SECOND), piece(SECOND)),
    reason: 'textDiffers',
  },
  {
    name: 'the last piece comes twice',
    events: closing(piece(THIRD), SPEECH_OFF),
    reason: 'textLonger',
  },
  {
    name: 'two pieces are the other way round',
    events: [SPEECH_ON, piece(SECOND), piece(FIRST), piece(THIRD), SPEECH_OFF],
    reason: 'textDiffers',
  },
  {
    name: 'a word is another one',
    events: middle(piece(SECOND.replace('Nothing', 'Something'))),
    reason: 'textDiffers',
  },
  {
    name: 'a letter is a capital one',
    events: middle(piece(SECOND.toUpperCase())),
    reason: 'textDiffers',
  },
  {
    name: 'a full stop is missing',
    events: middle(piece(SECOND.replace('.', ''))),
    reason: 'textDiffers',
  },
  {
    name: 'a space is missing between two words',
    events: middle(piece(SECOND.replace(' ', ''))),
    reason: 'textSpacing',
  },
  {
    name: 'each piece holds everything played so far',
    events: [SPEECH_ON, piece(FIRST), piece(`${FIRST} ${SECOND}`), piece(READBACK), SPEECH_OFF],
    reason: 'textDiffers',
  },
  { name: 'the closing is missing', events: closing(), reason: 'order' },
  { name: 'the closing is an opening', events: closing(SPEECH_ON), reason: 'order' },
  {
    name: 'the last piece comes after the closing',
    events: [SPEECH_ON, piece(FIRST), piece(SECOND), SPEECH_OFF, piece(THIRD)],
    reason: 'textShorter',
  },
  ...[
    { name: 'a final prompt', event: prompt('hello'), reason: 'order' },
    { name: 'an unfinished prompt', event: prompt('hello', false), reason: 'order' },
    { name: 'an event about the caller', event: CALLER_ON, reason: 'order' },
    { name: 'a key', event: keyPress(), reason: 'key' },
    { name: 'an interrupt', event: INTERRUPT, reason: 'interrupt' },
    { name: 'a platform error', event: PLATFORM_ERROR, reason: 'platformError' },
  ].map(({ name, event, reason }) => ({
    name: `${name} comes between the last piece and the closing`,
    events: closing(event, SPEECH_OFF),
    reason,
  })),
  ...[
    { name: 'a key', event: keyPress(), reason: 'key' },
    { name: 'an interrupt', event: INTERRUPT, reason: 'interrupt' },
    { name: 'a platform error', event: PLATFORM_ERROR, reason: 'platformError' },
    {
      name: 'an info message with an unknown name',
      event: { type: 'info', name: 'somethingElse', value: 'on' },
      reason: 'otherEvent',
    },
    {
      name: 'an info message with no name',
      event: { type: 'info', value: 'on' },
      reason: 'otherEvent',
    },
    {
      name: 'a message of an unknown type',
      event: { type: 'playback', value: 1 },
      reason: 'otherEvent',
    },
    { name: 'a key with another field', event: { ...keyPress(), at: 1 }, reason: 'otherEvent' },
    {
      name: 'an interrupt with another field',
      event: { ...INTERRUPT, at: 1 },
      reason: 'otherEvent',
    },
  ].map(({ name, event, reason }) => ({
    name: `${name} comes in the middle`,
    events: inside(event),
    reason,
  })),
  ...other(SPEECH_ON).map(({ name, event, reason }) => ({
    name: `the value of the opening comes ${name}`,
    events: opening(event),
    reason,
  })),
  ...other(piece(SECOND))
    .filter(({ name }) => !['in capital letters', 'with a space'].includes(name))
    .map(({ name, event, reason }) => ({
      name: `the text of a piece comes ${name}`,
      events: middle(event),
      reason,
    })),
  ...other(SPEECH_OFF).map(({ name, event, reason }) => ({
    name: `the value of the closing comes ${name}`,
    events: closing(event),
    reason,
  })),
  ...other(CALLER_ON).map(({ name, event, reason }) => ({
    name: `the value of an event about the caller comes ${name}`,
    events: inside(event),
    reason,
  })),
];

describe('[T06] event tracker: a message that is missing, repeated, out of order or of another form', () => {
  it.each(FAULTS)(
    '[T06] $name: the line stays unknown, and the next reading of the same words is judged by its own stretch',
    ({ events, reason }) => {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      for (const event of events) {
        call.hear(event);
        steady(call, 'ua', 'unknown');
      }
      call.send(['ub', READBACK]);
      call.hear(...playedOut(READBACK));
      expect(call.answers('ua', 'ub')).toEqual(['unknown', 'finished']);
      expect(call.told).toEqual(['ub finished']);
      expect(call.judged()).toEqual([`ua unknown ${reason}`, 'ub finished played']);
    },
  );

  it.each(FAULTS)(
    '[T06] $name: a line sent with the next reading, and one with other words, finish as well',
    ({ events }) => {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      call.hear(...events);
      call.send(['ub', UNCERTAIN], ['uc', READBACK]);
      call.hear(...playedOut(UNCERTAIN, READBACK));
      call.send(['ud', ANSWER]);
      call.hear(...playedOut(ANSWER));
      expect(call.answers('ua', 'ub', 'uc', 'ud')).toEqual([
        'unknown',
        'finished',
        'finished',
        'finished',
      ]);
    },
  );

  it.each([
    { name: 'a platform error', event: PLATFORM_ERROR, reason: 'platformError' },
    { name: 'an interrupt', event: INTERRUPT, reason: 'interrupt' },
    {
      name: 'an opening that cannot be read',
      event: { type: 'info', name: 'agentSpeaking', value: 'started' },
      reason: 'value',
    },
  ])(
    '[T06] $name while a line waits for its first audio: the line is unknown for good, though it is then played as ever',
    ({ event, reason }) => {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      call.hear(event, ...playedOut(READBACK));
      steady(call, 'ua', 'unknown');
      expect(call.judged()).toEqual([`ua unknown ${reason}`]);
      call.send(['ub', READBACK]);
      call.hear(...playedOut(READBACK));
      steady(call, 'ub', 'finished');
    },
  );

  it('[T06] messages that say nothing about speech do not matter while a line waits for its first audio', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(
      SPEECH_OFF,
      CALLER_ON,
      CALLER_OFF,
      prompt('hello'),
      { type: 'info', name: 'somethingElse', value: 'on' },
      { type: 'other' },
      ...playedOut(READBACK),
    );
    steady(call, 'ua', 'finished');
  });

  it('[T06] a stretch that opens with nothing sent is not the call’s: a line sent into it is not finished with it', () => {
    const call = trackedCall();
    call.hear(SPEECH_ON);
    call.send(['ua', READBACK]);
    call.hear(...PIECES, SPEECH_OFF);
    steady(call, 'ua', 'unknown');
    expect(call.judged()).toEqual(['ua unknown order']);
    call.send(['ub', READBACK]);
    call.hear(...playedOut(READBACK));
    steady(call, 'ub', 'finished');
  });

  it('[T06] a line sent into a stretch that never closed is judged by the opening after its send', () => {
    const call = trackedCall();
    call.send(['ua', ANSWER]);
    call.hear(SPEECH_ON, ...sentencesOf(ANSWER).map(piece));
    call.send(['ub', READBACK]);
    call.hear(...playedOut(READBACK));
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'finished']);
  });

  it('[T06] with values nobody expected every answer stays unknown, and every line has a log line that says why', () => {
    const call = trackedCall();
    const speaking = (value: unknown): Wire => ({ type: 'info', name: 'agentSpeaking', value });
    for (const id of ['ua', 'ub', 'uc']) {
      call.send([id, READBACK]);
      call.hear(speaking('started'), ...PIECES, speaking('stopped'));
    }
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'unknown', 'unknown']);
    expect(call.judged()).toEqual(['ua unknown value', 'ub unknown value', 'uc unknown value']);
  });

  it('[T06] with no events at all nothing is ever answered, and nothing is logged', () => {
    const call = trackedCall();
    for (let line = 0; line < 200; line += 1) {
      call.send([`u${'a'.repeat(1 + (line % 9))}${String.fromCharCode(97 + (line % 26))}`, ANSWER]);
      call.hear(keyPress(), prompt('hello'));
    }
    expect(call.told).toEqual([]);
    expect(call.capture.records()).toEqual([]);
  });
});

/** A message, and the reason logged when it takes back an answer it follows. */
interface Doubtful {
  readonly name: string;
  readonly event: Wire;
  readonly reason: string;
}

/** What can only follow the end of a stretch when that was not its end, or when more is amiss. */
const OUT_OF_PLACE: readonly Doubtful[] = [
  { name: 'the closing again', event: SPEECH_OFF, reason: 'order' },
  { name: 'the last piece again', event: piece(THIRD), reason: 'order' },
  { name: 'a piece with words never sent', event: piece('Hello there.'), reason: 'order' },
  { name: 'an empty piece', event: piece(''), reason: 'order' },
  ...[SPEECH_ON, SPEECH_OFF].flatMap((event) =>
    other(event).map((form) => ({
      ...form,
      name: `a speaking event, ${String(event.value)}, ${form.name}`,
    })),
  ),
  ...other(piece(THIRD))
    .filter(({ name }) => !['in capital letters', 'with a space'].includes(name))
    .map((form) => ({ ...form, name: `the text of a piece ${form.name}` })),
  {
    name: 'an info message with an unknown name',
    event: { type: 'info', name: 'somethingElse', value: 'on' },
    reason: 'otherEvent',
  },
  {
    name: 'an info message with no name',
    event: { type: 'info', value: 'off' },
    reason: 'otherEvent',
  },
  {
    name: 'a message of an unknown type',
    event: { type: 'playback', value: 1 },
    reason: 'otherEvent',
  },
  {
    name: 'a key with another field',
    event: { ...keyPress('1'), at: 1 },
    reason: 'otherEvent',
  },
  { name: 'a platform error', event: PLATFORM_ERROR, reason: 'platformError' },
  { name: 'an interrupt', event: INTERRUPT, reason: 'interrupt' },
];

/** What the caller does, in every form the platform can report it. It says nothing about the end. */
const BY_THE_CALLER: readonly Wire[] = [
  keyPress('1'),
  prompt('hello', false),
  prompt('hello'),
  CALLER_ON,
  CALLER_OFF,
  ...other(CALLER_ON).map(({ event }) => event),
];

describe('[T06] event tracker: what follows a stretch that ended by itself', () => {
  /** Two lines that were played in one stretch, both finished. */
  const ended = (): TrackedCall => {
    const call = trackedCall();
    call.send(['ua', ANSWER], ['ub', READBACK]);
    call.hear(...playedOut(ANSWER, READBACK));
    expect(call.answers('ua', 'ub')).toEqual(['finished', 'finished']);
    return call;
  };
  /** Both answers are gone, once and for good, and what is sent later is judged as ever. */
  const expectTakenBack = (call: TrackedCall, reason: string): void => {
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
    expect(call.told).toEqual(['ua finished', 'ub finished', 'ua unknown', 'ub unknown']);
    expect(call.takenBack()).toEqual([`ub unknown ${reason}`]);
    call.scheduler.advanceBy(60_000);
    call.hear(...playedOut(ANSWER, READBACK));
    call.send(['ua', ANSWER], ['uy', UNCERTAIN], ['uz', READBACK]);
    call.hear(...playedOut(UNCERTAIN, READBACK));
    expect(call.answers('ua', 'ub', 'uz')).toEqual(['unknown', 'unknown', 'finished']);
    expect(call.told.filter((line) => /^u[ab] /u.test(line))).toHaveLength(4);
    expect(call.takenBack()).toHaveLength(1);
  };

  it.each([
    { name: 'an opening with nothing to play', event: SPEECH_ON, reason: 'order' },
    ...OUT_OF_PLACE,
  ])(
    '[T06] $name: the answer is taken back for every line of the stretch, and whoever is told of the first finds none of them finished',
    ({ event, reason }) => {
      const call = ended();
      const seen: string[][] = [];
      const stop = call.tracker.onChange(() => seen.push(call.answers('ua', 'ub')));
      call.hear(event);
      stop();
      expect(seen).toEqual([
        ['unknown', 'unknown'],
        ['unknown', 'unknown'],
      ]);
      expectTakenBack(call, reason);
    },
  );

  it('[T06] a message whose reading throws takes it back as well', () => {
    const call = ended();
    call.tracker.observe({
      get type(): never {
        throw new Error('cannot be read');
      },
    });
    expectTakenBack(call, 'otherEvent');
  });

  it('[T06] nothing the caller does takes it back: not a key, a prompt or an event about their speech, read or not', () => {
    const call = ended();
    for (const event of BY_THE_CALLER) {
      call.hear(event);
      expect(call.answers('ua', 'ub'), JSON.stringify(event)).toEqual(['finished', 'finished']);
    }
    expect(call.told).toEqual(['ua finished', 'ub finished']);
    expect(call.takenBack()).toEqual([]);
  });

  it('[T06] the opening of a line sent since takes nothing back, and from then on nothing else does', () => {
    for (const { name, event } of OUT_OF_PLACE) {
      const call = ended();
      call.send(['uc', UNCERTAIN]);
      call.hear(SPEECH_ON, event);
      expect(call.answers('ua', 'ub'), name).toEqual(['finished', 'finished']);
      expect(call.takenBack(), name).toEqual([]);
    }
  });

  it.each(OUT_OF_PLACE)(
    '[T06] $name while a line sent since waits for its first audio: the answer before it is taken back all the same',
    ({ event, reason }) => {
      const call = ended();
      call.send(['uc', UNCERTAIN]);
      call.hear(event);
      expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'unknown', 'unknown']);
      expect(call.takenBack()).toEqual([`ub unknown ${reason}`]);
    },
  );

  it('[T06] an interrupt as the caller speaks, with a line sent since that has not opened, is about that line: the answer before it stays, unless a key came while the line waited', () => {
    for (const keys of [[], [keyPress('1')]]) {
      const call = ended();
      call.send(['uc', UNCERTAIN]);
      call.hear(...keys, CALLER_ON, INTERRUPT);
      const inDoubt = keys.length > 0;
      const before = inDoubt ? 'unknown' : 'finished';
      expect(call.answers('ua', 'ub', 'uc')).toEqual([
        before,
        before,
        inDoubt ? 'unknown' : 'interrupted',
      ]);
      expect(call.takenBack()).toEqual(inDoubt ? ['ub unknown interrupt'] : []);
      // Only that one interrupt is about the line: with nothing left to cut off it is out of place.
      call.hear(INTERRUPT);
      expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
      expect(call.takenBack()).toHaveLength(1);
    }
  });

  it('[T06] only the stretch that ended last is in doubt', () => {
    const call = ended();
    call.send(['uc', UNCERTAIN]);
    call.hear(...playedOut(UNCERTAIN), SPEECH_OFF);
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['finished', 'finished', 'unknown']);
    expect(call.takenBack()).toEqual(['uc unknown order']);
  });

  it('[T06] what was cut off stays interrupted, whatever follows', () => {
    for (const { name, event } of [
      { name: 'an opening with nothing to play', event: SPEECH_ON },
      ...OUT_OF_PLACE,
    ]) {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      call.hear(SPEECH_ON, piece(FIRST), CALLER_ON, ...cutOff('Nothing'), event);
      steady(call, 'ua', 'interrupted');
      expect(call.told, name).toEqual(['ua interrupted']);
      expect(call.takenBack(), name).toEqual([]);
    }
  });
});

describe('[T06] event tracker: the same words more than once', () => {
  it('[T06] two readings of the same words waiting, and only one is played: it cannot be told which, so neither is finished', () => {
    const call = trackedCall();
    call.send(['ua', READBACK], ['ub', READBACK]);
    call.hear(...playedOut(READBACK));
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
    expect(call.judged()).toEqual(['ub unknown textShorter']);
  });

  it('[T06] a reading the platform may have refused, and the same words again: hearing them once finishes neither, hearing them twice finishes the second', () => {
    for (const times of [1, 2]) {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      call.hear(PLATFORM_ERROR);
      call.send(['ub', READBACK]);
      call.hear(...playedOut(...Array.from({ length: times }, () => READBACK)));
      expect(call.answers('ua', 'ub'), `heard ${times} times`).toEqual([
        'unknown',
        times === 2 ? 'finished' : 'unknown',
      ]);
      expect(call.judged().at(-1)).toBe(
        times === 2 ? 'ub finished played' : 'ub unknown sameWords',
      );
    }
  });

  it('[T06] after a reading that may still be to come, a line with other words before the next reading settles which was heard', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(PLATFORM_ERROR);
    call.send(['ub', UNCERTAIN], ['uc', READBACK]);
    call.hear(...playedOut(UNCERTAIN, READBACK));
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['unknown', 'finished', 'finished']);
  });

  it('[T06] a line that opened again without having been heard is kept in mind: the next line with its words is not finished by it', () => {
    const call = trackedCall();
    call.send(['ua', READBACK]);
    call.hear(SPEECH_ON, SPEECH_ON);
    call.send(['ub', READBACK]);
    call.hear(...PIECES, SPEECH_OFF);
    expect(call.answers('ua', 'ub')).toEqual(['unknown', 'unknown']);
    expect(call.judged()).toEqual(['ua unknown order', 'ub unknown sameWords']);
  });
});

describe('[T15] event tracker: what it logs', () => {
  it('[T15] every reason is one word of letters, and never the platform’s word for the call', () => {
    for (const reason of PLAYBACK_REASONS) {
      expect(reason).toMatch(/^[a-zA-Z]{1,31}$/);
      expect(reason.toLowerCase()).not.toContain('agent');
    }
    expect(new Set(PLAYBACK_REASONS).size).toBe(PLAYBACK_REASONS.length);
  });

  it('[T15] one line for each group of lines judged together, with four fields and no text, value or key', () => {
    const call = trackedCall();
    const secret = 'The till code is 4815 1623.';
    call.send(['ua', secret], ['ub', READBACK]);
    call.hear(...playedOut(secret, READBACK));
    call.send(['uc', READBACK]);
    call.hear(SPEECH_ON, piece('4815 1623'), prompt('my number is 98765'), keyPress('9'));
    call.hear(...cutOff('4815'));
    call.send(['ud', secret]);
    call.hear({ type: 'info', name: 'agentSpeaking', value: 'started 4815' });
    const records = call.capture.records().filter(({ event }) => event === 'playbackJudged');
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual(
        ['answer', 'event', 'level', 'msg', 'reason', 'sentId', 'time'].sort(),
      );
    }
    const text = call.capture.textWithoutLoggerNumbers();
    expect(text).not.toMatch(KEYPAD_CHARACTER);
    expect(text).not.toMatch(/till|cashier|started|number/iu);
  });

  it('[T15] one line for an answer taken back, of the same four fields and with nothing of the message that did it', () => {
    for (const { event } of OUT_OF_PLACE) {
      const call = trackedCall();
      call.send(['ua', ANSWER], ['ub', READBACK]);
      call.hear(...playedOut(ANSWER, READBACK), { ...event, till: 'code 4815' });
      const records = call.capture
        .records()
        .filter(({ event: logged }) => logged === 'playbackTakenBack');
      expect(records).toHaveLength(1);
      expect(Object.keys(records[0] ?? {}).sort()).toEqual(
        ['answer', 'event', 'level', 'msg', 'reason', 'sentId', 'time'].sort(),
      );
      expect(records[0]).toMatchObject({ sentId: 'ub', answer: 'unknown' });
      expect(PLAYBACK_REASONS as readonly unknown[]).toContain(records[0]?.reason);
      // Nor does the line name the event or its fields.
      expect(JSON.stringify(records[0])).not.toMatch(/speaking|played|till|playback"/iu);
      const text = call.capture.textWithoutLoggerNumbers();
      expect(text).not.toMatch(KEYPAD_CHARACTER);
      expect(text).not.toMatch(/code|cashier|hello/iu);
    }
  });

  it('[T15] a line of speech judged alone for each fault names the fault, and nothing else is logged but event shapes', () => {
    const reasons = new Set<string>();
    for (const { events } of FAULTS) {
      const call = trackedCall();
      call.send(['ua', READBACK]);
      call.hear(...events, ...playedOut(READBACK));
      for (const line of call.judged()) reasons.add(line.split(' ').at(-1) ?? '');
      const others = call.capture.records().map(({ event }) => event);
      for (const event of others) expect(['playbackJudged', 'playbackEventShape']).toContain(event);
    }
    for (const reason of reasons) expect(PLAYBACK_REASONS as readonly string[]).toContain(reason);
  });

  it('[T06] a listener that throws is logged and keeps neither the other lines nor the other listeners from hearing', () => {
    const call = trackedCall();
    const heard: UtteranceId[] = [];
    call.tracker.onChange(() => {
      throw new Error('listener failed on 4815');
    });
    call.tracker.onChange((id) => heard.push(id));
    call.send(['ua', ANSWER], ['ub', READBACK]);
    call.hear(...playedOut(ANSWER, READBACK));
    expect(heard).toEqual(['ua', 'ub']);
    expect(call.told).toEqual(['ua finished', 'ub finished']);
    const failures = () =>
      call.capture.records().filter((r) => r.event === 'playbackListenerFailed').length;
    expect(failures()).toBe(2);
    // So it is when the answers are taken back.
    call.hear(SPEECH_OFF);
    expect(heard).toEqual(['ua', 'ub', 'ua', 'ub']);
    expect(call.told.slice(2)).toEqual(['ua unknown', 'ub unknown']);
    expect(failures()).toBe(4);
    expect(call.capture.textWithoutLoggerNumbers()).not.toContain('listener failed on');
  });
});
