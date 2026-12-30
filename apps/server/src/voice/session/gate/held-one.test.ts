import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { createEventPlaybackTracker, createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  keyPress,
  piece,
  sentencesOf,
  type Wire,
} from '../playback/test-support.js';
import {
  MAX_INTERRUPTED_READBACKS,
  MAX_UNCERTAIN_READINGS,
  type Confirmation,
  type GateKeyResult,
  type Turn,
} from '../types.js';
import {
  CHANGED,
  GUARD_MS,
  LIFE_MS,
  QUESTION,
  QUIET_MS,
  SUBJECTS,
  WITHHELD,
  gateHarness,
  type GateHarness,
  type Subject,
} from './test-support.js';

/*
 * What a key 1 does in every state of a pending confirmation, with nothing held, with words of the
 * caller open, and after a question that the call has asked back about them (docs/FEATURES.md,
 * section 6.5; docs/TEST_PLAN.md, T06): on a tracker that says what the test has it say, on the one
 * that follows the platform's events, and on the one that never knows anything. For each it is
 * stated what the gate answers, what the caller hears, which reading the confirmation waits on, that
 * nothing else of the confirmation has changed, and whether it is still held. And what every other
 * key does after a 1 that was held, before the question that is asked again has been sent.
 */

const TRACKERS = ['scripted', 'event', 'fail-closed'] as const;
type TrackerName = (typeof TRACKERS)[number];

const HOLDS = ['nothing held', 'words open', 'a question back open'] as const;
type HoldName = (typeof HOLDS)[number];

/** One call, with the tracker told what a call with that tracker would tell it. */
interface Call {
  readonly h: GateHarness;
  readonly tracker: TrackerName;
  /** The platform's messages, for the tracker that follows them. */
  readonly hear: (...wires: readonly Wire[]) => void;
  /** What waits is said. */
  readonly say: () => string[];
  /** Everything said and not yet played is played to its end. Nothing is known of it where nothing can be. */
  readonly playOut: () => void;
  readonly press: () => GateKeyResult;
}

function call(subject: Subject, tracker: TrackerName): Call {
  const events = createEventPlaybackTracker({
    clock: { now: () => c.h.scheduler.now() },
    logger: createLogger({ destination: createLineCapture().destination }),
  });
  const chosen = {
    scripted: undefined,
    event: events,
    'fail-closed': createFailClosedPlaybackTracker(),
  }[tracker];
  const h = gateHarness(subject, chosen === undefined ? {} : { tracker: chosen });
  let unplayed: string[] = [];
  const c: Call = {
    h,
    tracker,
    hear: (...wires) => {
      if (tracker === 'event') for (const wire of wires) events.observe(inbound(wire));
    },
    say: () => {
      const fresh = h.fresh();
      unplayed.push(...fresh);
      return fresh;
    },
    playOut: () => {
      c.say();
      if (unplayed.length === 0) return;
      c.hear(SPEECH_ON, ...unplayed.flatMap(sentencesOf).map(piece), SPEECH_OFF);
      if (tracker === 'scripted') h.report('finished');
      unplayed = [];
    },
    press: () => {
      c.hear(keyPress('1'));
      return h.gate.key('1');
    },
  };
  h.begin();
  return c;
}

/** The question is heard to its end and the guard window passes. */
function hearToTheEnd(c: Call): void {
  c.playOut();
  c.h.scheduler.advanceBy(GUARD_MS);
  expect(c.h.current().state, 'the question was heard').toBe('armed');
}

/**
 * The call gives up telling whether the question was heard. For the tracker that follows the events, an
 * end of speech that nothing opened leaves in doubt what has become of each reading.
 */
function giveUp({ h, tracker, hear }: Call): void {
  for (let said = 0; said <= MAX_UNCERTAIN_READINGS; said += 1) {
    h.fresh();
    if (tracker === 'scripted') h.report('unknown');
    hear(SPEECH_OFF);
    expect(h.reply('yes')).toBe('uncertain');
  }
}

interface State {
  readonly name: string;
  /** What a 1 comes to on each tracker, with nothing held; null where the state never comes there. */
  readonly one: Readonly<Record<TrackerName, GateKeyResult | null>>;
  /** What waits to be said as the 1 comes. */
  readonly waits?: (subject: Subject) => string[];
  /** Whether a further 1 changes nothing at all there. */
  readonly unchanged?: true;
  /** Whether a reading is in flight that can still be heard to its end as it is. */
  readonly plays?: true;
  bring(c: Call): void;
}

const everywhere = (result: GateKeyResult): Record<TrackerName, GateKeyResult> => ({
  scripted: result,
  event: result,
  'fail-closed': result,
});

const asksForOne = (c: Call): void => {
  hearToTheEnd(c);
  c.h.gate.heard(c.h.turn());
  expect(c.press()).toBe('held');
};

const STATES: readonly State[] = [
  {
    name: 'its question not said yet',
    one: { scripted: 'discarded', event: 'reprompted', 'fail-closed': 'reprompted' },
    waits: (subject) => [QUESTION[subject]],
    plays: true,
    bring: () => undefined,
  },
  {
    name: 'its question being said',
    one: { scripted: 'discarded', event: 'reprompted', 'fail-closed': 'reprompted' },
    plays: true,
    bring: (c) => {
      c.say();
      c.hear(SPEECH_ON);
    },
  },
  {
    name: 'its question said, with no way to tell whether it was heard',
    one: everywhere('reprompted'),
    bring: ({ h, tracker, say }) => {
      say();
      if (tracker === 'scripted') h.report('unknown');
    },
  },
  {
    name: 'its question heard, inside the guard window',
    one: { scripted: 'discarded', event: 'discarded', 'fail-closed': null },
    plays: true,
    bring: (c) => {
      c.playOut();
      c.h.scheduler.advanceBy(GUARD_MS - 1);
    },
  },
  {
    name: 'its question heard to its end',
    one: { scripted: 'consented', event: 'consented', 'fail-closed': null },
    bring: hearToTheEnd,
  },
  {
    name: 'its question heard, and that taken back since',
    one: { scripted: 'reprompted', event: 'reprompted', 'fail-closed': null },
    bring: (c) => {
      hearToTheEnd(c);
      c.hear(INTERRUPT);
      if (c.tracker === 'scripted') c.h.report('unknown');
      expect(c.h.current().state, 'the gate asks again only at the key').toBe('armed');
    },
  },
  {
    name: 'its question cut off, and not read again yet',
    one: everywhere('discarded'),
    bring: ({ h, say }) => {
      say();
      h.gate.interrupted('utteranceEnded');
    },
  },
  {
    name: 'its question cut off as often as it is read again',
    one: everywhere('discarded'),
    bring: ({ h, say }) => {
      for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
        say();
        h.gate.interrupted('utteranceEnded');
        h.scheduler.advanceBy(QUIET_MS);
      }
      expect(say()).toEqual([sessionPrompts.readbackStopped(h.subject)]);
    },
  },
  {
    name: 'its question with no words',
    one: everywhere('discarded'),
    bring: ({ h, say }) => {
      h.readable = false;
      expect(say()).toEqual([WITHHELD]);
      h.readable = true;
    },
  },
  {
    name: 'the call having given up, with its question in flight',
    one: everywhere('reprompted'),
    bring: (c) => {
      giveUp(c);
      expect(c.h.fresh()).toEqual([sessionPrompts.stillUncertain(c.h.subject)]);
    },
  },
  {
    name: 'the call having given up, with no question in flight',
    one: everywhere('reprompted'),
    bring: (c) => {
      giveUp(c);
      c.h.fresh();
      c.h.gate.interrupted('utteranceEnded');
      c.h.scheduler.advanceBy(QUIET_MS);
      expect(c.h.current().utteranceId).toBeNull();
      expect(c.h.fresh()).toEqual([]);
    },
  },
  {
    name: 'its question asked again for a 1 that was held, and that not said yet',
    one: { scripted: 'discarded', event: 'discarded', 'fail-closed': null },
    waits: (subject) => [sessionPrompts.answerNotCounted(subject), QUESTION[subject]],
    unchanged: true,
    plays: true,
    bring: asksForOne,
  },
  {
    name: 'its question asked again for a 1 that was held, and that being said',
    one: { scripted: 'discarded', event: 'reprompted', 'fail-closed': null },
    plays: true,
    bring: (c) => {
      asksForOne(c);
      c.say();
      c.hear(SPEECH_ON);
    },
  },
];

/** What a 1 comes to, all of it, as the caller and the call find it. */
interface Outcome {
  readonly result: GateKeyResult;
  /** What the caller hears from the key on, before anything else happens. */
  readonly says: readonly string[];
  /** What the confirmation is then; null once it is over. */
  readonly state: Confirmation['state'] | null;
  /** The reading it waits on, against the one before the key. */
  readonly reading: 'as before' | 'a new one' | 'none';
  readonly held: boolean;
}

function expected(state: State, one: GateKeyResult, hold: HoldName, subject: Subject): Outcome {
  const question = QUESTION[subject];
  const again = { state: 'reading', reading: 'a new one', held: false } as const;
  if (one === 'reprompted') {
    return { result: one, says: [sessionPrompts.consentUncertain(subject), question], ...again };
  }
  if (one === 'consented') {
    if (hold === 'nothing held') {
      return { result: one, says: [], state: null, reading: 'none', held: false };
    }
    return { result: 'held', says: [sessionPrompts.answerNotCounted(subject), question], ...again };
  }
  return {
    result: 'discarded',
    says: state.waits?.(subject) ?? [],
    state: 'reading',
    reading: 'as before',
    held: hold === 'a question back open' || (state.unchanged === true && hold === 'words open'),
  };
}

function holdWith(h: GateHarness, hold: HoldName): Turn {
  const turn = h.turn();
  if (hold !== 'nothing held') h.gate.heard(turn);
  if (hold === 'a question back open') h.gate.askedBack(turn);
  return turn;
}

const ROWS = SUBJECTS.flatMap((subject) =>
  TRACKERS.flatMap((tracker) =>
    STATES.flatMap((state) =>
      HOLDS.flatMap((hold) => {
        const one = state.one[tracker];
        if (one === null) return [];
        const wanted = expected(state, one, hold, subject);
        return [{ subject, tracker, name: state.name, hold, result: wanted.result, state, wanted }];
      }),
    ),
  ),
);

describe('[T06] a 1 in every state of a confirmation', () => {
  it.each(ROWS)(
    '[T06] $subject, $tracker tracker, $name, $hold: $result',
    ({ subject, tracker, hold, state, wanted }) => {
      const c = call(subject, tracker);
      const { h } = c;
      state.bring(c);
      const turn = holdWith(h, hold);
      const before = h.current();
      expect(h.over).toEqual([]);

      expect(c.press()).toBe(wanted.result);
      const after = h.gate.pending();
      expect(after?.state ?? null).toBe(wanted.state);
      expect(c.say()).toEqual(wanted.says);
      expect(h.errors).toEqual([]);
      if (after === null) {
        expect(h.over).toEqual(['consented']);
        return;
      }
      expect(h.over, 'nothing is sent, withdrawn or over').toEqual([]);
      expect(after, 'the count, the target version and the expiry stay').toEqual({
        ...before,
        state: after.state,
        utteranceId: after.utteranceId,
      });
      expect(after.utteranceId === before.utteranceId, 'the reading it waits on').toBe(
        wanted.reading === 'as before',
      );
      if (wanted.reading === 'a new one') expect(after.utteranceId).not.toBeNull();

      // Words that hold the confirmation can have its question read again, once; others cannot.
      h.gate.understood(turn, 'asked');
      expect(c.say(), wanted.held ? 'it is held' : 'it is not held').toEqual(
        wanted.held ? [QUESTION[subject]] : [],
      );
    },
  );

  it.each(ROWS.filter(({ tracker, state }) => tracker !== 'fail-closed' && state.plays === true))(
    '[T06] $subject, $tracker tracker, $name, $hold: after that 1 ($result) nothing is sent before a reading was heard to its end; then one 1 counts, once, unless words or a question back are still open',
    ({ subject, tracker, hold, state, wanted }) => {
      const c = call(subject, tracker);
      const { h } = c;
      state.bring(c);
      holdWith(h, hold);
      c.press();
      hearToTheEnd(c);
      expect(h.over).toEqual([]);
      if (wanted.held) {
        expect(c.press(), 'the question back, or the words, are open').toBe('held');
        expect(h.over).toEqual([]);
        expect(c.say()).toEqual([sessionPrompts.answerNotCounted(subject), QUESTION[subject]]);
        hearToTheEnd(c);
      }
      expect(c.press()).toBe('consented');
      expect(c.press()).toBe('not-pending');
      expect(h.over).toEqual(['consented']);
    },
  );
});

describe('[T06] a 1 that was held', () => {
  it.each(SUBJECTS)(
    '[T06] %s: the target is not read for it, and the time does not start again; one that has changed ends the confirmation at the 1 after the new reading',
    (subject) => {
      const c = call(subject, 'scripted');
      const { h } = c;
      hearToTheEnd(c);
      const { expiresAt } = h.current();
      h.gate.heard(h.turn());
      let read = 0;
      h.onTargetRead = () => {
        read += 1;
      };
      h.version = CHANGED;
      expect(c.press()).toBe('held');
      expect(read, 'the target was not read').toBe(0);
      expect(h.current().expiresAt).toBe(expiresAt);
      hearToTheEnd(c);
      expect(c.press()).toBe('stale');
      expect(h.over).toEqual(['targetChanged']);

      const late = call(subject, 'scripted');
      hearToTheEnd(late);
      late.h.gate.heard(late.h.turn());
      late.h.scheduler.advanceBy(LIFE_MS - GUARD_MS - 1);
      expect(late.press()).toBe('held');
      late.h.scheduler.advanceBy(1);
      expect(late.h.over, 'it runs out when it would have').toEqual(['expired']);
      expect(late.say(), 'and what waited is not said').toEqual([]);
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: before the new reading is said, a 2, a no and a star do what they do before any reading is said',
    (subject) => {
      const heldOne = (): Call => {
        const c = call(subject, 'event');
        asksForOne(c);
        return c;
      };
      const two = heldOne().h;
      expect(two.gate.key('2')).toBe('cancelled');
      expect(two.fresh(), 'nothing more is said').toEqual([]);
      const no = heldOne().h;
      expect(no.reply('no')).toBe('cancelled');
      expect(no.fresh()).toEqual([]);
      const star = heldOne().h;
      expect(star.gate.key('*')).toBe('released');
      expect(star.fresh()).toEqual([sessionPrompts.answerNotCounted(subject), QUESTION[subject]]);
      for (const h of [two, no, star]) expect(h.over).not.toContain('consented');
    },
  );

  /** Every key but 2 and star. */
  const OTHER_KEYS = ['0', '1', '3', '4', '5', '6', '7', '8', '9', '#'] as const;
  const PRESSED_NEXT = SUBJECTS.flatMap((subject) =>
    (['scripted', 'event'] as const).flatMap((tracker) =>
      OTHER_KEYS.map((key) => ({ subject, tracker, key })),
    ),
  );

  it.each(PRESSED_NEXT)(
    '[T06] $subject, $tracker tracker: a $key before the new reading is said changes nothing and adds no line; the reading comes as it was asked for, and one 1 after it counts, once',
    ({ subject, tracker, key }) => {
      const c = call(subject, tracker);
      const { h } = c;
      asksForOne(c);
      const asked = h.current();
      const pressed = (): GateKeyResult => {
        c.hear(keyPress(key));
        return h.gate.key(key);
      };
      expect(pressed()).toBe('discarded');
      // Also with words that came since, which it leaves open.
      const turn = h.turn();
      h.gate.heard(turn);
      expect(pressed()).toBe('discarded');
      expect(h.current()).toEqual(asked);
      expect(c.say()).toEqual([sessionPrompts.answerNotCounted(subject), QUESTION[subject]]);
      hearToTheEnd(c);
      expect(c.press(), 'the words that came since are still open').toBe('held');

      expect(pressed()).toBe('discarded');
      hearToTheEnd(c);
      expect(h.over).toEqual([]);
      expect(c.press()).toBe('consented');
      expect(c.press()).toBe('not-pending');
      expect(h.over).toEqual(['consented']);
    },
  );

  it.each(SUBJECTS)(
    '[T06] %s: once the new reading has been sent, a 7 gets what it gets there without a held 1',
    (subject) => {
      for (const [tracker, result] of [
        ['scripted', 'discarded'],
        ['event', 'reprompted'],
      ] as const) {
        const c = call(subject, tracker);
        asksForOne(c);
        c.say();
        expect(c.h.gate.key('7')).toBe(result);
        expect(c.h.over).toEqual([]);
      }
    },
  );
});
