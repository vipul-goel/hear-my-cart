import { describe, expect, it } from 'vitest';

import {
  ABOUT_TEA,
  FRESH,
  LAPSED,
  LAPSE_MS,
  MoreCall,
  OFFERS,
  askingFor,
  freshly,
} from './more-requests-consent-support.js';
import {
  CANNOT_CONFIRM,
  KEY_TOO_EARLY,
  SAY_YES_OR_NO,
  TOO_EARLY,
  type Mode,
} from './spoken-consent-support.js';

/*
 * How an offer that nobody asked for comes to its end (docs/TEST_PLAN.md, T06; docs/FEATURES.md,
 * sections 6.5 and 6.6; docs/keypad.md). It must not stand in the way: a sound, a report that is never
 * taken back and a key keep it no longer than its 10 seconds after the last sign of the caller. Unless
 * the caller says yes or no, it ends with one line, and with no word of a request or a change, since
 * the caller asked for neither.
 */

const MODES = ['staffed', 'solo'] as const;
const CALLS = MODES.flatMap((mode) =>
  (['event', 'scripted'] as const).flatMap((tracker) =>
    OFFERS.map(
      (ask) => [`${ask.title}, ${mode} call, ${tracker} tracker`, ask, mode, tracker] as const,
    ),
  ),
);
/** The same with the tracker that never knows when a message has ended. */
const ALL_CALLS = [
  ...CALLS,
  ...OFFERS.map(
    (ask) =>
      [`${ask.title}, staffed call, fail-closed tracker`, ask, 'staffed', 'fail-closed'] as const,
  ),
];

/**
 * How long a report that the caller speaks holds anything after their last sign, as everywhere in a
 * call (docs/FEATURES.md, section 6.6): the report that they have stopped can be lost.
 */
const SPEAKING_MS = 10_000;
/** No question waits for its answer longer than this (docs/FEATURES.md, section 6.5). */
const LONGEST_MS = 45_000;
/** For the turn of the scheduler and the small waits of the call itself. */
const SLACK_MS = 2_000;
/** The same where the time it runs from is worked out and not listened for. */
const MARGIN_MS = 500;

/** What belongs to a request or a change that the caller asked for, and to no offer. */
const OF_A_REQUEST =
  /timed out|you can ask for (?:it|the change) again|changed on the bill|fresh readback|new readback/i;

const lapses = (call: MoreCall): readonly number[] =>
  call
    .timedLines()
    .filter(({ text }) => text === LAPSED)
    .map(({ at }) => at);

/** It is over, with its one line and no other, and nothing was sent or can be sent any more. */
async function expectEndedByItself(call: MoreCall): Promise<number> {
  expect(
    call.lines().filter((line) => OF_A_REQUEST.test(line)),
    'nothing of a request',
  ).toEqual([]);
  const [at = Number.NaN, ...more] = lapses(call);
  expect(at, 'the line of its end').not.toBeNaN();
  expect(more, 'once').toEqual([]);
  expect(call.gate(), 'nothing waits').toBe('none');
  await call.hearOut();
  await call.press('1');
  await call.answer('Yes.');
  await call.silence(3_000);
  call.expectNoneSent();
  return at;
}

/**
 * How long the words of a line take by the estimate: 1 second, and 0.45 seconds for each word
 * (docs/TRD.md, "Told"; docs/FEATURES.md, F03).
 */
const estimatedMs = (line: string): number => 1_000 + 450 * line.trim().split(/\s+/u).length;

/**
 * The estimated end of the question that is asked again, after everything sent before it
 * (docs/TRD.md, section 9.4). `before` is how many lines had been said when the offer was the last.
 */
function estimatedEnd(call: MoreCall, before: number): number {
  const lines = call.timedLines();
  const again = lines.findIndex(({ text }, index) => index >= before && text.includes(call.asks));
  return lines
    .slice(before - 1, again + 1)
    .reduce((end, { at, text }) => Math.max(end, at) + estimatedMs(text), 0);
}

const voice = (call: MoreCall, state: 'on' | 'off'): Promise<void> =>
  call.frame('callerSpeaking', { state });

describe.each(ALL_CALLS)('[T06] %s', (_title, ask, mode, tracker) => {
  it('[T06] the caller is reported as speaking, and never as done: it ends by itself 10 seconds after that report has lost its force', async () => {
    const call = await askingFor(ask, mode, tracker);
    await call.hearOut();
    await call.pass(1_000);
    await voice(call, 'on');
    const sign = call.now();
    await call.silence(60_000);
    const at = await expectEndedByItself(call);
    expect(at - sign, 'not under a caller who may be speaking').toBeGreaterThanOrEqual(SPEAKING_MS);
    expect(at - sign).toBeLessThanOrEqual(SPEAKING_MS + LAPSE_MS + SLACK_MS);
  });

  it.each([
    ['a short sound', 800],
    ['a long sound', 14_000],
  ])(
    '[T06] %s without words after the message: it ends 10 seconds after the sound, also when the question is being read again by then',
    async (_sound, ms) => {
      const call = await askingFor(ask, mode, tracker);
      await call.hearOut();
      await call.pass(1_000);
      await voice(call, 'on');
      await call.silence(ms);
      await voice(call, 'off');
      const sign = call.now();
      await call.silence(50_000);
      const at = await expectEndedByItself(call);
      expect(at - sign).toBeGreaterThanOrEqual(LAPSE_MS - 100);
      expect(at - sign).toBeLessThanOrEqual(LAPSE_MS + SLACK_MS);
    },
  );
});

describe.each(CALLS)('[T06] %s', (_title, ask, mode, tracker) => {
  const READ_AGAIN = [
    ['"repeat"', (call: MoreCall) => call.speak('Repeat.')],
    ['"which keys"', (call: MoreCall) => call.speak('Which keys?')],
    ['key 7', (call: MoreCall) => call.press('7')],
  ] as const;

  it.each(READ_AGAIN)(
    '[T06] %s has it read again, and its 10 seconds begin again after that reading',
    async (_way, again) => {
      const call = await askingFor(ask, mode, tracker);
      await call.untilArmed();
      await call.silence(3_000);
      call.heard();
      await again(call);
      expect(call.heard().at(-1)).toContain(call.asks);
      await call.hearOut();
      const over = call.now();
      await call.silence(LAPSE_MS - 500);
      expect(lapses(call), 'not yet').toEqual([]);
      await call.silence(20_000);
      const at = await expectEndedByItself(call);
      expect(at - over).toBeGreaterThanOrEqual(LAPSE_MS - 100);
      expect(at - over).toBeLessThanOrEqual(LAPSE_MS + SLACK_MS);
    },
  );

  it.each(READ_AGAIN)(
    '[T06] %s, and a fresh yes to that reading sends it once',
    async (_way, again) => {
      const call = await askingFor(ask, mode, tracker);
      await call.untilArmed();
      await call.silence(3_000);
      await again(call);
      await freshly(call, 'yes');
      call.expectSentOnly();
    },
  );

  it.each([
    ['over the message', () => Promise.resolve()],
    ['straight after it', (call: MoreCall) => call.untilArmed()],
  ] as const)(
    '[T06] a yes too early, %s: the question is asked again and the offer is kept for its 10 seconds after that reading',
    async (_when, before) => {
      const call = await askingFor(ask, mode, tracker);
      await before(call);
      call.heard();
      await call.words('Yes.');
      const [told, again = ''] = call.heard();
      expect(told).toBe(TOO_EARLY.draft);
      expect(again).toContain(call.asks);
      call.expectNoneSent();
      await call.hearOut();
      await call.silence(LAPSE_MS - 500);
      expect(lapses(call), 'it is kept').toEqual([]);
      call.expectNoneSent();
      await call.silence(20_000);
      await expectEndedByItself(call);
    },
  );

  it.each(FRESH)(
    '[T06] a yes too early, and then a fresh %s to the question asked again: it is sent once',
    async (way) => {
      const call = await askingFor(ask, mode, tracker);
      await call.untilArmed();
      await call.words('Yes.');
      call.expectNoneSent();
      await freshly(call, way);
      call.expectSentOnly();
    },
  );

  it('[T06] asked for again with 7 until the longest time of a question is up: it ends with its own line', async () => {
    const call = await askingFor(ask, mode, tracker);
    for (let time = 0; time < 12 && call.gate() !== 'none'; time += 1) {
      await call.hearOut();
      await call.silence(4_000);
      if (call.gate() !== 'none') await call.press('7');
    }
    await call.silence(15_000);
    await expectEndedByItself(call);
  });

  it('[T06] the message cut off by a sound three times, and then silence: it ends with its own line', async () => {
    const call = await askingFor(ask, mode, tracker);
    for (let time = 0; time < 3; time += 1) {
      for (let wait = 0; wait < 60 && call.player.unheard().length === 0; wait += 1) {
        await call.pass(250);
      }
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutBySound({ pass: call.pass });
      await call.pass(1_000);
    }
    await call.silence(60_000);
    await expectEndedByItself(call);
  });
});

describe.each(MODES)('[T06] the item of an offer on a %s call', (mode: Mode) => {
  const CHANGES = [
    ['is scanned once more', (call: MoreCall) => void call.fakes.register.scan('TEA')],
    ['is taken off the bill', (call: MoreCall) => void call.fakes.register.setQuantity('TEA', 0)],
  ] as const;
  const MOMENTS = [
    ['while the message plays', () => Promise.resolve()],
    ['after the message', (call: MoreCall) => call.untilArmed()],
  ] as const;

  it.each(
    CHANGES.flatMap(([what, change]) =>
      MOMENTS.map(([when, until]) => [what, when, change, until] as const),
    ),
  )(
    '[T06] %s %s: it ends with its own line, and nothing is said of a change that could be asked for again',
    async (_what, _when, change, until) => {
      const call = await askingFor(ABOUT_TEA, mode, 'event');
      await until(call);
      change(call);
      await call.silence(40_000);
      await expectEndedByItself(call);
    },
  );

  it.each(CHANGES.flatMap(([what, change]) => FRESH.map((way) => [what, way, change] as const)))(
    '[T06] %s, and a %s follows at once: nothing is sent, and nothing is said of a change to ask for again',
    async (_what, way, change) => {
      const call = await askingFor(ABOUT_TEA, mode, 'event');
      await call.untilArmed();
      // So that the yes is begun late enough to count, if the item had not changed.
      await call.pass(3_000);
      change(call);
      if (way === '1') await call.press('1');
      else await call.speak('Yes.');
      await call.silence(15_000);
      call.expectNoneSent();
      await expectEndedByItself(call);
    },
  );
});

describe('[T06] the bill stops or the cashier is ready while an offer waits', () => {
  it.each([
    [
      'the register sends nothing',
      (call: MoreCall): void => {
        call.fakes.register.setAvailability('stale');
      },
    ],
    [
      'the cashier marks the basket ready',
      (call: MoreCall): void => {
        call.fakes.register.setState('READY');
      },
    ],
  ] as const)('[T06] %s: it ends with its own line', async (_what, change) => {
    const call = await askingFor(ABOUT_TEA, 'staffed', 'event');
    await call.untilArmed();
    change(call);
    await call.silence(50_000);
    await expectEndedByItself(call);
  });
});

describe.each(MODES)('[T06] a key at an offer on a %s call', (mode: Mode) => {
  /**
   * All but 1, 2, 7 and star. While a question waits they are no hotkeys and do nothing to it
   * (docs/FEATURES.md, sections 6.2 and 6.5; docs/keypad.md, "After a request is read back").
   */
  const KEYS = ['0', '3', '4', '5', '6', '8', '9', '#'];

  it.each(KEYS)(
    '[T06] %s after the message, again and again: it does nothing and says nothing, and the offer ends 10 seconds after its message all the same',
    async (key) => {
      const call = await askingFor(ABOUT_TEA, mode, 'event');
      await call.hearOut();
      const over = call.now();
      await call.untilArmed();
      call.heard();
      let pressed = 0;
      while (call.gate() !== 'none' && call.now() < over + 30_000) {
        await call.press(key);
        pressed += 1;
        call.expectNoneSent();
        await call.silence(1_500);
      }
      expect(pressed, 'how often it was pressed').toBeGreaterThanOrEqual(4);
      // The reminder is for 5 seconds of silence: between keys it may come or not, but only once.
      const heard = call.heard();
      const others = heard.filter((line) => line !== SAY_YES_OR_NO);
      expect(others, 'nothing for the key').toEqual([LAPSED]);
      expect(heard.length - others.length, 'reminders').toBeLessThanOrEqual(1);
      const at = await expectEndedByItself(call);
      expect(at - over).toBeGreaterThanOrEqual(LAPSE_MS - 100);
      expect(at - over).toBeLessThanOrEqual(LAPSE_MS + SLACK_MS);
    },
  );

  it('[T06] 3 after the message: no total is said, the offer is kept, and a fresh 1 or a fresh yes sends it once', async () => {
    for (const way of FRESH) {
      const call = await askingFor(ABOUT_TEA, mode, 'event');
      await call.untilArmed();
      call.heard();
      await call.press('3');
      expect(call.heard()).toEqual([]);
      expect(call.gate(), 'it still waits').toBe('armed');
      call.expectNoneSent();
      await freshly(call, way);
      call.expectSentOnly();
    }
  });

  it.each(['0', '3', '5'])(
    '[T06] %s that cuts the message off came too early: the call says so and asks again, and the 10 seconds run from the end of that reading',
    async (key) => {
      const call = await askingFor(ABOUT_TEA, mode, 'event');
      call.heard();
      await call.player.cutWithKey(key, { pass: call.pass });
      const [told, again = '', ...more] = call.heard();
      expect([KEY_TOO_EARLY.draft, CANNOT_CONFIRM.draft]).toContain(told);
      expect(again).toContain(call.asks);
      expect(more, 'nothing of what the key does elsewhere').toEqual([]);
      call.expectNoneSent();
      await call.hearOut();
      const over = call.now();
      await call.silence(LAPSE_MS - 500);
      expect(lapses(call), 'not yet').toEqual([]);
      await call.silence(20_000);
      const at = await expectEndedByItself(call);
      expect(at - over).toBeGreaterThanOrEqual(LAPSE_MS - 100);
      expect(at - over).toBeLessThanOrEqual(LAPSE_MS + SLACK_MS);
    },
  );

  it.each(
    (['event', 'scripted', 'fail-closed'] as const).flatMap((tracker) =>
      ['0', '3', '5'].map((key) => [key, tracker] as const),
    ),
  )(
    '[T06] %s while the message plays on, %s tracker: the call says that it did not count and asks again, and the 10 seconds run from the end of that reading, or from its estimated end where the call cannot know it',
    async (key, tracker) => {
      const call = await askingFor(ABOUT_TEA, mode, tracker);
      const asked = call.now();
      await call.player.startPlaying({ pass: call.pass });
      const before = call.lines().length;
      const since = (): readonly string[] => call.lines().slice(before);
      await call.press(key);
      expect(call.lines()[before - 1], 'the offer was said last').toContain(call.asks);
      const readAgain = (): boolean => since().some((line) => line.includes(call.asks));
      for (let wait = 0; wait < 60 && !readAgain(); wait += 1) await call.silence(250);
      expect(readAgain(), 'asked again').toBe(true);
      await call.hearOut();
      const over = call.now();
      await call.silence(50_000);
      const said = since();
      expect([KEY_TOO_EARLY.draft, CANNOT_CONFIRM.draft]).toContain(said[0]);
      const ownLines = [KEY_TOO_EARLY.draft, CANNOT_CONFIRM.draft, SAY_YES_OR_NO, LAPSED];
      expect(
        said.filter((line) => !ownLines.includes(line) && !line.includes(call.asks)),
        'nothing of what the key does elsewhere',
      ).toEqual([]);
      const at = await expectEndedByItself(call);
      expect(at - over).toBeGreaterThanOrEqual(LAPSE_MS - 100);
      // A call that is never told the end of a message counts from the time it allows for the reading.
      if (tracker === 'fail-closed') expect(at - asked).toBeLessThanOrEqual(LONGEST_MS + SLACK_MS);
      else if (tracker === 'event') {
        // The key has put the playback in doubt, so here too it is the estimated end that counts.
        expect(at - estimatedEnd(call, before)).toBeLessThanOrEqual(LAPSE_MS + MARGIN_MS);
        expect(at - asked, 'before the longest time is up').toBeLessThan(LONGEST_MS);
      } else expect(at - over).toBeLessThanOrEqual(LAPSE_MS + SLACK_MS);
    },
  );

  it.each(['event', 'scripted', 'fail-closed'] as const)(
    '[T06] a key in every reading, %s tracker: the longest time of a question is the bound, and it ends with its own line',
    async (tracker) => {
      const call = await askingFor(ABOUT_TEA, mode, tracker);
      const asked = call.now();
      const before = call.lines().length;
      let pressed = 0;
      while (call.gate() !== 'none' && call.now() < asked + 70_000) {
        if (call.player.unheard().length > 0) {
          await call.player.cutWithKey('3', { pass: call.pass });
          pressed += 1;
        }
        await call.pass(500);
        call.expectNoneSent();
      }
      expect(pressed).toBeGreaterThanOrEqual(2);
      const at = await expectEndedByItself(call);
      expect(at - asked).toBeLessThanOrEqual(LONGEST_MS + SLACK_MS);
      // A 3 pressed as it ends comes when nothing waits, and is a hotkey again.
      const standing = call.lines().slice(before, call.lines().indexOf(LAPSED));
      expect(standing.length).toBeGreaterThan(0);
      expect(standing.join(' '), 'no total while it waits').not.toMatch(/current total/);
    },
  );

  it('[T06] star ends it and pauses speech, and nothing can be sent after it', async () => {
    const call = await askingFor(ABOUT_TEA, mode, 'event');
    await call.untilArmed();
    await call.press('*');
    expect(call.gate()).toBe('none');
    await call.hearOut();
    await call.press('1');
    await call.silence(20_000);
    call.expectNoneSent();
    expect(call.lines().filter((line) => OF_A_REQUEST.test(line))).toEqual([]);
  });
});

it.each(['8', '9'])(
  '[T06] %s does nothing on a staffed call: the offer still waits, and a fresh 1 sends it once',
  async (key) => {
    const call = await askingFor(ABOUT_TEA, 'staffed', 'event');
    await call.untilArmed();
    call.heard();
    await call.press(key);
    expect(call.heard()).toEqual([]);
    await freshly(call, '1');
    call.expectSentOnly();
  },
);
