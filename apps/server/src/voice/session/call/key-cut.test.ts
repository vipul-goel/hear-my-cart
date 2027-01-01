import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  OBSERVED_CALLS,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  fixtureSequences,
  inbound,
  keyPress,
  piece,
  playedSteps,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import { REPLAY_HOLD_LIMIT_MS, type UtteranceId } from '../types.js';
import { KEY_CUT_MS, createKeyCuts } from './key-cut.js';
import {
  GUARD_MS,
  LAST_PIECE,
  LOST,
  QUIET_MS,
  READBACK,
  TOO_EARLY,
  TRACKERS,
  UNCERTAIN,
  UNDISTURBED,
  YES_OR_NO,
  harness,
  later,
  pending,
  type CallHarness,
} from './test-support.js';

/*
 * The `interrupt` for speech that a key cut off, which comes a moment after the key and often after
 * the answer to it was sent (docs/FEATURES.md, F06 and F08; docs/TEST_PLAN.md, T06). It is about what
 * was sent before the key: a reading of a readback sent since is neither lost nor said twice.
 */

/* ------------------------------------------------------------------------------------------ *
 * The rule alone
 * ------------------------------------------------------------------------------------------ */

/** Lines and messages, each at its time, and for every `interrupt` the lines it can be about. */
function charged(
  steps: readonly { readonly at: number; readonly send?: string; readonly hear?: Wire }[],
): Record<number, string> {
  const clock = createFakeScheduler(0);
  const cuts = createKeyCuts(clock);
  const sent: string[] = [];
  const found: Record<number, string> = {};
  for (const { at, send, hear } of steps) {
    clock.advanceBy(at - clock.now());
    if (send !== undefined) {
      cuts.utteranceSent(send as UtteranceId);
      sent.push(send);
    }
    if (hear === undefined) continue;
    cuts.observe(inbound(hear));
    if (hear.type !== 'interrupt') continue;
    const sentBeforeKey = cuts.interrupted();
    found[at] =
      sentBeforeKey === null
        ? 'anything'
        : sent.filter((id) => sentBeforeKey(id as UtteranceId)).join(' ');
    // A line that was not sent yet is never what a key cut off.
    if (sentBeforeKey !== null) expect(sentBeforeKey('unsent' as UtteranceId)).toBe(false);
  }
  return found;
}

describe('[T06] which interrupt reports what a key cut off', () => {
  it.each([
    // The caller spoke before the audio of three lines began; the four keys came in silence.
    { call: OBSERVED_CALLS.first, about: { 16046: 'anything' } },
    // Two keys, then the caller's voice twice.
    {
      call: OBSERVED_CALLS.second,
      about: { 4698: 'ua', 10892: 'ua ub uc ud', 15210: 'anything', 17691: 'anything' },
    },
    {
      call: OBSERVED_CALLS.third,
      about: {
        5363: 'ua',
        10165: 'ua ub uc',
        20421: 'ua ub uc ud ue uf',
        50380: 'ua ub uc ud ue uf ug uh ui uj uk',
      },
    },
  ])(
    '[T06] $call.name: the interrupt after each key that cut the speech is about the lines sent before that key, and every other one about anything',
    ({ call, about }) => {
      const steps = playedSteps(call).map((step) =>
        'send' in step ? { at: step.at, send: step.send[0] } : { at: step.at, hear: step.hear },
      );
      expect(charged(steps)).toEqual(about);
    },
  );

  it.each(fixtureSequences())(
    '[T06] the fixture $name: its interrupt, if it has one, is about the lines the fixture states',
    ({ steps, interruptIsAbout }) => {
      const found = charged(
        steps.map((step) =>
          'send' in step ? { at: step.at, send: step.send[0] } : { at: step.at, hear: step.hear },
        ),
      );
      const stated = Array.isArray(interruptIsAbout)
        ? interruptIsAbout.join(' ')
        : interruptIsAbout;
      expect(Object.values(found)).toEqual(stated === null ? [] : [stated]);
    },
  );

  const START = [
    { at: 0, send: 'ua' },
    { at: 300, hear: SPEECH_ON },
    { at: 900, hear: piece('One.') },
  ];
  const speaking = (value: unknown): Wire => ({ type: 'info', name: 'agentSpeaking', value });
  /** The key at 1,000, then the answer to it, the end of the old speech and the interrupt. */
  const cut = (interruptAt = 1_014, stop: Wire = SPEECH_OFF) => [
    { at: 1_000, hear: keyPress() },
    { at: 1_003, send: 'ub' },
    { at: 1_008, hear: stop },
    { at: 1_012, hear: piece('Tw') },
    { at: interruptAt, hear: INTERRUPT },
  ];

  it('[T06] within the bound it is the key’s, and after it not', () => {
    expect(charged([...START, ...cut()])).toEqual({ 1014: 'ua' });
    const last = 1_000 + KEY_CUT_MS;
    expect(charged([...START, ...cut(last)])).toEqual({ [last]: 'ua' });
    expect(charged([...START, ...cut(last + 1)])).toEqual({ [last + 1]: 'anything' });
    // Seen on live calls: 3 to 14 ms. Any speech was first heard 242 ms after its send or later, and
    // speech sent after a key 253 ms or later.
    expect(KEY_CUT_MS).toBeGreaterThan(14);
    expect(KEY_CUT_MS).toBeLessThan(242);
  });

  it.each<{ name: string; steps: readonly { at: number; send?: string; hear?: Wire }[] }>([
    { name: 'there was no key', steps: [...START, ...cut().slice(1)] },
    {
      name: 'the key came before the call began to speak',
      steps: [
        START[0] ?? { at: 0 },
        { at: 200, hear: keyPress() },
        ...START.slice(1),
        ...cut().slice(1),
      ],
    },
    {
      name: 'the key came once the speech had ended',
      steps: [...START, { at: 950, hear: SPEECH_OFF }, ...cut()],
    },
    {
      name: 'the speech has not stopped',
      steps: [...START, ...cut().filter(({ hear }) => hear !== SPEECH_OFF)],
    },
    {
      name: 'the speech has stopped twice',
      steps: [...START, ...cut().toSpliced(3, 0, { at: 1_010, hear: SPEECH_OFF })],
    },
    {
      name: 'the new speech has begun',
      steps: [...START, ...cut().toSpliced(4, 0, { at: 1_013, hear: SPEECH_ON })],
    },
    {
      name: 'the closing event says another word',
      steps: [...START, ...cut(1_014, speaking('stopped'))],
    },
    {
      name: 'the closing event says it in capitals',
      steps: [...START, ...cut(1_014, speaking('OFF'))],
    },
    { name: 'the closing event has no text', steps: [...START, ...cut(1_014, speaking(false))] },
    {
      name: 'the closing event has one more field',
      steps: [...START, ...cut(1_014, { ...SPEECH_OFF, at: 1 })],
    },
    {
      name: 'the opening event says another word',
      steps: [START[0] ?? { at: 0 }, { at: 300, hear: speaking('started') }, ...cut()],
    },
  ])('[T06] it can be about anything when $name', ({ steps }) => {
    expect(charged(steps)).toEqual({ 1014: 'anything' });
  });

  it('[T06] one key accounts for one interrupt; the next one can be about anything', () => {
    expect(charged([...START, ...cut(), { at: 1_020, hear: INTERRUPT }])).toEqual({
      1014: 'ua',
      1020: 'anything',
    });
  });

  it('[T06] of two keys before the speech stopped the later one counts, and a key after that changes nothing', () => {
    const steps = [
      ...START,
      { at: 1_000, hear: keyPress() },
      { at: 1_001, send: 'ub' },
      { at: 1_002, hear: keyPress() },
      { at: 1_003, send: 'uc' },
      { at: 1_008, hear: SPEECH_OFF },
      { at: 1_009, hear: keyPress() },
      { at: 1_010, send: 'ud' },
      { at: 1_014, hear: INTERRUPT },
    ];
    expect(charged(steps)).toEqual({ 1014: 'ua ub' });
  });

  describe('[T06] with an event about the caller’s speech', () => {
    const [press = { at: 0 }, ...after] = cut();
    /** Forms of the event. Only its name counts, not what it says or whether it can be read. */
    const FORMS: readonly Wire[] = [
      CALLER_ON,
      CALLER_OFF,
      { ...CALLER_ON, value: 'maybe' },
      { ...CALLER_ON, value: false },
      { ...CALLER_ON, at: 1 },
      { type: 'info', name: 'clientSpeaking' },
    ];

    it.each(after.map((_, before) => ({ before })))(
      '[T06] between the key and the interrupt, before message $before after the key: it can be about anything, since the caller’s voice may have cut the speech off',
      ({ before }) => {
        const at = after[before]?.at ?? 0;
        for (const hear of FORMS) {
          const steps = [...START, press, ...after.toSpliced(before, 0, { at, hear })];
          expect(charged(steps), JSON.stringify(hear)).toEqual({ 1014: 'anything' });
        }
      },
    );

    it('[T06] before the key or after the interrupt it changes nothing', () => {
      for (const hear of FORMS) {
        const steps = [
          ...START,
          { at: 999, hear },
          press,
          ...after,
          { at: 1_015, hear },
          { at: 1_200, hear: SPEECH_ON },
          { at: 2_000, hear: keyPress() },
          { at: 2_002, hear: SPEECH_OFF },
          { at: 2_003, hear: INTERRUPT },
        ];
        expect(charged(steps), JSON.stringify(hear)).toEqual({ 1014: 'ua', 2003: 'ua ub' });
      }
    });
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The session with each tracker a phone call can have
 * ------------------------------------------------------------------------------------------ */

describe.each(TRACKERS)('[T06] call session with $name: a key that cuts the speech off', (kind) => {
  const { track } = kind;
  const followsEvents = kind.name === 'the event tracker';

  /** Where among the messages after the key the answer to it is sent. */
  it.each([0, 1, 2, 3])(
    '[T06] the readback is read again once, and that reading is neither lost nor said twice, when it is sent after %i of the messages that follow the key',
    (before) => {
      const h = harness(track);
      h.reading();
      h.hear(keyPress('1'));
      expect(h.told).toEqual(['key reprompted']);
      const after = cutOff('Press 1');
      for (const [index, wire] of after.entries()) {
        if (index === before) h.send();
        h.hear(wire);
      }
      h.send();
      expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
      expect(pending(h)).toEqual(UNDISTURBED);

      // It is played, and is not read again however long the caller waits. Where the tracker can tell
      // that it was heard to its end, the silence after it is one in which the call asks for an answer.
      later(h, [300, SPEECH_ON], [4_000, piece(`${UNCERTAIN} ${READBACK}`)], [0, SPEECH_OFF]);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS + QUIET_MS);
      expect(h.fresh()).toEqual(followsEvents ? [YES_OR_NO] : []);
      // A fresh key counts where the tracker can tell that the reading was heard to its end.
      h.hear(keyPress('1'));
      expect(h.told.slice(1)).toEqual(
        followsEvents ? ['consented', 'key consented'] : ['key reprompted'],
      );
    },
  );

  it('[T06] two keys in a row that each cut a reading: each is answered with one new reading, and no reading counts as interrupted', () => {
    const h = harness(track);
    h.reading();
    for (let round = 0; round < 2; round += 1) {
      h.hear(keyPress('3'));
      h.scheduler.advanceBy(3);
      expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
      later(h, [5, SPEECH_OFF], [1, piece('Pre')], [2, INTERRUPT]);
      expect(pending(h)).toEqual(UNDISTURBED);
      later(h, [290, SPEECH_ON], [2_000, piece(UNCERTAIN)]);
    }
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.fresh()).toEqual([]);
  });

  /** The key has been answered with a new reading, which has been sent. */
  const answered = (h: CallHarness): void => {
    h.reading();
    h.hear(keyPress('1'));
    h.scheduler.advanceBy(3);
    expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
    expect(pending(h)).toEqual(UNDISTURBED);
  };
  /** The reading in flight is lost, and read again once the caller has had time to finish. */
  const expectCharged = (h: CallHarness): void => {
    expect(pending(h)).toEqual(LOST);
    expect(h.told.at(-1)).toBe('caller active');
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual([READBACK]);
  };

  it.each<{ name: string; steps: readonly (readonly [number, Wire])[] }>([
    {
      name: 'a second interrupt after that of the key',
      steps: [
        [5, SPEECH_OFF],
        [1, piece('Pre')],
        [2, INTERRUPT],
        [1, INTERRUPT],
      ],
    },
    {
      name: 'an interrupt once the new speech has begun',
      steps: [
        [5, SPEECH_OFF],
        [1, piece('Pre')],
        [60, SPEECH_ON],
        [1, INTERRUPT],
      ],
    },
    { name: 'an interrupt before the speech has stopped', steps: [[5, INTERRUPT]] },
    {
      name: 'an interrupt later than the bound',
      steps: [
        [5, SPEECH_OFF],
        [1, piece('Pre')],
        [KEY_CUT_MS - 8, INTERRUPT],
      ],
    },
    {
      name: 'an interrupt after an event with another value than expected',
      steps: [
        [5, { type: 'info', name: 'agentSpeaking', value: 'stopped' }],
        [1, piece('Pre')],
        [2, INTERRUPT],
      ],
    },
    {
      name: 'an interrupt after an event about the caller’s speech that came after the key',
      steps: [
        [5, SPEECH_OFF],
        [0, CALLER_ON],
        [1, piece('Pre')],
        [2, INTERRUPT],
      ],
    },
  ])('[T06] $name is about the new reading too: it is lost, and read again later', ({ steps }) => {
    const h = harness(track);
    answered(h);
    later(h, ...steps);
    expectCharged(h);
  });

  it('[T06] a key just before the speech ends by itself, and then the caller’s voice before the answer to the key is heard: that answer is what the interrupt is about, and it is read again later', () => {
    const h = harness(track);
    h.reading();
    h.hear(piece(LAST_PIECE), keyPress('1'), SPEECH_OFF);
    h.send();
    expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
    expect(pending(h)).toEqual(UNDISTURBED);
    later(h, [40, CALLER_ON], [2, INTERRUPT]);
    expectCharged(h);
  });

  it('[T06] an interrupt with no key before it, from the caller’s voice, loses the reading in flight', () => {
    const h = harness(track);
    h.reading();
    later(h, [0, CALLER_ON], [1, SPEECH_OFF], [0, piece('Pre')], [0, INTERRUPT]);
    expect(h.told.at(-1)).toBe('caller active');
    expectCharged(h);
  });

  it('[T06] an interrupt after a key pressed in silence loses the reading that answered the key', () => {
    const h = harness(track);
    h.reading();
    // It is over, but its last words were not reported, so no tracker takes it for heard.
    h.hear(SPEECH_OFF);
    h.scheduler.advanceBy(2_000);
    h.hear(keyPress('1'));
    h.scheduler.advanceBy(3);
    expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
    later(h, [2, INTERRUPT]);
    expectCharged(h);
  });

  it('[T06] a reading sent before the key, and still in flight, is what the key cut off: it is lost', () => {
    const h = harness(track);
    h.reading();
    // The star goes on to the flow, and the confirmation waits as before.
    h.hear(keyPress('*'));
    expect(h.told).toEqual(['key']);
    h.scheduler.advanceBy(3);
    expect(pending(h)).toEqual(UNDISTURBED);
    later(h, [5, SPEECH_OFF], [1, piece('Pre')], [2, INTERRUPT]);
    expect(pending(h)).toEqual(LOST);
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.fresh()).toEqual([READBACK]);
  });

  describe('[T06] while a request cannot be read back', () => {
    const WITHHELD = 'I cannot read your request back now. Nothing was sent.';
    /** What the request is read back in: no words, until a test gives it some. */
    let words = '';
    beforeEach(() => {
      words = '';
    });
    const request = { readback: () => words, readbackWithheld: () => WITHHELD };

    /** The key has been pressed. Its answer is sent after so many of the messages that follow it. */
    const saidOnce = (h: CallHarness, sentAfter: number): void => {
      for (const [index, wire] of cutOff('was').entries()) {
        if (index === sentAfter) h.send();
        h.hear(wire);
      }
      h.send();
      expect(h.fresh()).toEqual([WITHHELD]);
      expect(pending(h)).toEqual({ state: 'reading', reading: false, interruptions: 0 });
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS + QUIET_MS);
      expect(h.fresh()).toEqual([]);
      // The request still waits: once it can be read back, a 7 reads it.
      words = READBACK;
      h.hear(keyPress('7'));
      h.send();
      expect(h.fresh()).toEqual([READBACK]);
    };

    it.each([0, 1, 2, 3])(
      '[T06] the words in place of the reading that a 7 asks for are not said twice, when they are sent after %i of the messages that follow the key',
      (sentAfter) => {
        const h = harness(track);
        h.ask(request);
        h.send();
        expect(h.fresh()).toEqual([WITHHELD]);
        later(h, [300, SPEECH_ON], [1_400, piece('I cannot read your request back now.')]);
        h.scheduler.advanceBy(300);
        h.hear(keyPress('7'));
        expect(h.told).toEqual(['key repeating']);
        saidOnce(h, sentAfter);
      },
    );

    it.each([0, 1, 2, 3])(
      '[T06] nor are they when the key opened the request, and they are sent after %i of the messages that follow it',
      (sentAfter) => {
        const h = harness(track);
        h.say('answer', 'There are two items on the bill.');
        h.send();
        h.fresh();
        later(h, [300, SPEECH_ON], [500, piece('There are')]);
        h.onKey = () => {
          h.ask(request);
        };
        h.hear(keyPress('5'));
        expect(h.told).toEqual(['key']);
        saidOnce(h, sentAfter);
      },
    );

    it('[T06] the words that the key itself cut off are said again after the wait, as after any interrupt', () => {
      const h = harness(track);
      h.ask(request);
      h.send();
      expect(h.fresh()).toEqual([WITHHELD]);
      later(h, [300, SPEECH_ON], [1_400, piece('I cannot read your request back now.')]);
      h.hear(keyPress('3'));
      expect(h.told).toEqual(['key discarded']);
      later(h, [5, SPEECH_OFF], [1, piece('Nothing')], [2, INTERRUPT]);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
      expect(h.fresh()).toEqual([]);
      h.scheduler.advanceBy(1);
      expect(h.fresh()).toEqual([WITHHELD]);
    });
  });

  /** Another line is said while the gate waits to read again, and a key it does nothing for cuts it. */
  const cutAnotherLine = (h: CallHarness): void => {
    h.say('answer', 'There are two items on the bill.');
    h.send();
    expect(h.fresh()).toEqual(['There are two items on the bill.']);
    later(h, [300, SPEECH_ON], [900, piece('There are')]);
    h.hear(keyPress('3'));
    expect(h.told.at(-1)).toBe('key discarded');
    later(h, [5, SPEECH_OFF], [1, piece('two')], [2, INTERRUPT]);
    expect(pending(h)).toEqual(LOST);
  };

  it('[T06] a gate that waits to read again after an earlier interruption is told of the interrupt: the wait starts again', () => {
    const h = harness(track);
    h.reading();
    later(h, [0, CALLER_ON], [1, SPEECH_OFF], [0, piece('Pre')], [0, INTERRUPT]);
    expect(pending(h)).toEqual(LOST);
    h.scheduler.advanceBy(1_000);
    cutAnotherLine(h);
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual([READBACK]);
  });

  it('[T06] so is one whose last reading was lost before it was sent', () => {
    const h = harness(track);
    h.ask();
    h.hear(prompt('wait', false));
    expect(pending(h)).toEqual(LOST);
    h.send();
    expect(h.fresh()).toEqual([]);
    cutAnotherLine(h);
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual([READBACK]);
  });

  it('[F06] an outcome that the key cut off is said again; one sent in answer to the key is not, until something cuts that off as well', () => {
    const h = harness(track);
    h.say('outcome', 'The price was corrected.');
    h.send();
    expect(h.fresh()).toEqual(['The price was corrected.']);
    later(h, [300, SPEECH_ON], [500, piece('The price')]);
    h.onKey = (_, { speech }) => {
      speech.say({ priority: 'outcome', render: () => 'Your request was sent.' });
    };
    h.hear(keyPress('5'));
    h.scheduler.advanceBy(3);
    expect(h.fresh()).toEqual(['Your request was sent.']);
    later(h, [5, SPEECH_OFF], [1, piece('was')], [2, INTERRUPT]);
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh()).toEqual(['The price was corrected.']);
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    expect(h.fresh()).toEqual([]);

    // The caller's voice cuts both off: now the answer to the key is said again as well.
    later(h, [0, SPEECH_ON], [300, CALLER_ON], [1, SPEECH_OFF], [0, piece('Your')], [0, INTERRUPT]);
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF);
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh().sort()).toEqual(['The price was corrected.', 'Your request was sent.']);
  });

  it('[T06] a turn of speech begun after the key goes on, while the one before it was ended by the key; the flow hears of the key alone', () => {
    const h = harness(track);
    h.say('answer', 'There are two items on the bill.');
    h.hear(prompt('how many items'));
    const first = h.session.turns.current();
    h.send();
    later(h, [300, SPEECH_ON], [500, piece('There are')]);
    expect(first?.isCurrent()).toBe(true);
    h.hear(keyPress('5'));
    expect(first?.isCurrent()).toBe(false);
    h.hear(prompt('and the total'));
    const second = h.session.turns.current();
    expect(second?.isCurrent()).toBe(true);
    later(h, [5, SPEECH_OFF], [1, piece('two')], [2, INTERRUPT]);
    expect(second?.isCurrent()).toBe(true);
    expect(h.told).toEqual(['speech', 'key', 'speech']);
    // Any other interrupt ends it, and is told.
    h.hear(INTERRUPT);
    expect(second?.isCurrent()).toBe(false);
    expect(h.told).toEqual(['speech', 'key', 'speech', 'caller active']);
  });

  it('[F06] alerts wait for the quiet after the interrupt, as after any other', () => {
    const h = harness(track);
    h.say('answer', 'There are two items on the bill.');
    h.send();
    h.fresh();
    later(h, [300, SPEECH_ON], [500, piece('There are')]);
    h.hear(keyPress('5'));
    later(h, [8, SPEECH_OFF], [4, piece('two')], [2, INTERRUPT]);
    h.session.speech.say({ priority: 'alert', render: () => 'Tea was scanned.' });
    h.scheduler.advanceBy(QUIET_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual(['Tea was scanned.']);
  });

  it('[T06] a reading that ends by itself, and a caller who speaks later, are as before', () => {
    const h = harness(track);
    // The readback is reported as one piece, so a yes counts from the guard window after all of it.
    h.asking();
    h.hear(piece(READBACK), SPEECH_OFF);
    h.scheduler.advanceBy(GUARD_MS);
    // A yes that begins just as the guard window ends sends nothing, on either tracker, and has the
    // question read again, so the 1 after it meets a new reading.
    h.hear(CALLER_ON, CALLER_OFF, prompt('yes send it'));
    const result = followsEvents ? 'answer began-early' : 'answer uncertain';
    expect(h.told).toEqual(['caller active', 'caller active', result]);
    expect(pending(h)).toEqual(UNDISTURBED);
    h.send();
    expect(h.fresh()).toEqual([followsEvents ? TOO_EARLY : UNCERTAIN, READBACK]);
    h.hear(keyPress('1'));
    expect(h.told).not.toContain('consented');
  });

  it('[T06] words that are no answer, after a reading that ended by itself, hold the confirmation: the first 1 after them sends nothing', () => {
    const h = harness(track);
    h.reading();
    h.hear(piece('Press 1 after the prompt.'), SPEECH_OFF);
    h.scheduler.advanceBy(GUARD_MS);
    h.hear(CALLER_ON, CALLER_OFF, prompt('how many packets are there'));
    expect(h.told).toEqual(['caller active', 'caller active', 'speech']);
    expect(pending(h)?.state).toBe(followsEvents ? 'armed' : 'reading');
    h.hear(keyPress('1'));
    expect(h.told.at(-1)).toBe(followsEvents ? 'key held' : 'key discarded');
    expect(h.told).not.toContain('consented');
  });
});
