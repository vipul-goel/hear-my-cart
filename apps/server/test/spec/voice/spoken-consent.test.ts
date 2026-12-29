import { describe, expect, it } from 'vitest';

import {
  SPEECH_PRIORITIES,
  createScriptedPlaybackTracker,
} from '../../../src/voice/session/index.js';
import {
  KNOWN_START_LEAD_MS,
  WINDOW_AT_LEAST_MS,
} from '../../../src/voice/session/call/certainly-after.js';
import {
  GUARD_MS,
  HOLD_WAIT_MS,
  QUESTION,
  QUIET_MS,
  UNCERTAIN_LINE,
  arm,
  buildWith,
  callSpeaks,
  callerSpeaks,
  cutOff,
  draftRequest,
  interruptCall,
  pauseOnStar,
  pendingOf,
  piecePlayed,
  playOut,
  press,
  receive,
  scriptedHarness,
  settle,
  wordsFrame,
} from './consent-harness.js';
import {
  FIRST_START_MS,
  KINDS,
  READBACKS,
  SPOKEN_MS,
  armNow,
  armed,
  arriveTogether,
  askOnEvents,
  askScripted,
  askUnknown,
  expectAskedAgain,
  expectConfirmedOnce,
  expectStillAsked,
  resultsOf,
  say,
  sayInTime,
  surelyNewAfterMs,
  type Armed,
  type Said,
} from './spoken-consent-support.js';

/*
 * A spoken yes or no to a question that was read back (docs/FEATURES.md, sections 6.5 and 6.8;
 * docs/TEST_PLAN.md, T06). A yes counts only when the caller certainly began it after the question
 * had finished playing and the guard window had passed, when nothing else was said since the
 * question, and when nothing the caller said before is still being worked out. Any other yes sends
 * and withdraws nothing, is kept for nothing, and gets the question again. A no ends the question in
 * every state.
 */

interface Case extends Said {
  readonly title: string;
}

const speaking = (at: number) => ({ sign: 'speaking', at }) as const;
const YES_IS_NEW_MS = surelyNewAfterMs('Yes.');

const EARLY: readonly Case[] = [
  {
    title: 'one millisecond before a beginning can count',
    signs: [speaking(FIRST_START_MS - 1)],
    wordsAt: FIRST_START_MS - 1 + SPOKEN_MS,
  },
  {
    title: 'at the instant the gate armed',
    signs: [speaking(0)],
    wordsAt: SPOKEN_MS,
  },
  {
    title: 'at the instant the gate armed, with the words long after',
    signs: [speaking(0)],
    wordsAt: YES_IS_NEW_MS + 1_000,
  },
  {
    title: 'too early, with a second report in time',
    signs: [speaking(FIRST_START_MS - 1), speaking(FIRST_START_MS + 200)],
    wordsAt: FIRST_START_MS + 200 + SPOKEN_MS,
  },
  {
    title: 'too early by a partial prompt, with a report in time',
    signs: [
      { sign: 'partial', at: FIRST_START_MS - 1 },
      { sign: 'speaking', at: FIRST_START_MS + 200 },
    ],
    wordsAt: FIRST_START_MS + 200 + SPOKEN_MS,
  },
];

const UNKNOWN: readonly Case[] = [
  { title: 'no sign at all', wordsAt: FIRST_START_MS + SPOKEN_MS },
  { title: 'no sign, one millisecond before the words must be new', wordsAt: YES_IS_NEW_MS - 1 },
  { title: 'the report together with the words', signs: [speaking(1_000)], wordsAt: 1_000 },
  {
    title: 'the report just too close to the words',
    signs: [speaking(1_000)],
    wordsAt: 1_000 + KNOWN_START_LEAD_MS - 1,
  },
  {
    title: 'only the report that the caller stopped speaking',
    signs: [{ sign: 'stopped', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'only a report with a value nobody knows',
    signs: [{ sign: 'unreadable', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'only a partial prompt',
    signs: [{ sign: 'partial', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'only an interruption',
    signs: [{ sign: 'interrupt', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'a partial prompt first and a report after it',
    signs: [{ sign: 'partial', at: 1_000 }, speaking(1_001)],
    wordsAt: 1_001 + SPOKEN_MS,
  },
];

const IN_TIME: readonly Case[] = [
  {
    title: 'at the first instant that counts',
    signs: [speaking(FIRST_START_MS)],
    wordsAt: FIRST_START_MS + KNOWN_START_LEAD_MS,
  },
  {
    title: 'one millisecond after the first instant that counts',
    signs: [speaking(FIRST_START_MS + 1)],
    wordsAt: FIRST_START_MS + 1 + SPOKEN_MS,
  },
  {
    title: 'two seconds after the question',
    signs: [speaking(2_000)],
    wordsAt: 2_000 + SPOKEN_MS,
  },
  { title: 'unknown, with words so late that they must be new', wordsAt: YES_IS_NEW_MS },
];

const titled = (cases: readonly Case[]) => cases.map((row) => [row.title, row] as const);

/** The guard window of these calls is not longer than the rule's own shortest window. */
it('[T06] the edges below are those of the rule’s own window, counted from the armed gate', () => {
  expect(FIRST_START_MS).toBe(WINDOW_AT_LEAST_MS);
  expect(GUARD_MS).toBeLessThanOrEqual(WINDOW_AT_LEAST_MS);
});

describe.each(KINDS)('[T06] a spoken yes to a %s: when the caller began it', (kind) => {
  it.each(titled(EARLY))(
    '[T06] begun %s: nothing happens and the question comes again',
    (_t, c) => {
      const call = armed(kind);
      const from = call.h.port.messages.length;
      say(call, c);
      expectAskedAgain(call, 'began-early', from);
    },
  );

  it.each(titled(UNKNOWN))(
    '[T06] a beginning that is not known (%s): nothing happens and the question comes again',
    (_t, c) => {
      const call = armed(kind);
      const from = call.h.port.messages.length;
      say(call, c);
      expectAskedAgain(call, 'start-unknown', from);
    },
  );

  it.each(titled(IN_TIME))('[T06] begun %s: confirmed exactly once', (_t, c) => {
    const call = armed(kind);
    const from = call.h.port.messages.length;
    say(call, c);
    expect(resultsOf(call)).toEqual(['consented']);
    expectConfirmedOnce(call);
    expect(call.h.flow.gateAnswers[0]?.pending, 'nothing is pending then').toBeNull();
    expect(call.h.flow.speeches, 'the words are worked out by nobody').toEqual([]);
    expect(call.h.port.texts(from), 'the gate says nothing itself').toEqual([]);
  });

  it('[T06] a yes begun while the question still played does not count, however late its words come', () => {
    const asked = askScripted(kind);
    receive(asked.h, callerSpeaks('on'));
    asked.h.scheduler.advanceBy(200);
    const call = armNow(asked);
    const from = call.h.port.messages.length;
    say(call, { wordsAt: YES_IS_NEW_MS + 2_000 });
    expectAskedAgain(call, 'began-early', from);
  });

  it('[T06] a yes begun before a new reading never answers the new reading', () => {
    const call = armed(kind);
    say(call, { wordsAt: FIRST_START_MS + SPOKEN_MS });
    expect(resultsOf(call)).toEqual(['start-unknown']);
    // The caller begins again at once, before the question that follows has been heard.
    receive(call.h, callerSpeaks('on'));
    const again = armNow(call);
    const from = again.h.port.messages.length;
    say(again, { wordsAt: SPOKEN_MS });
    expectAskedAgain(again, 'began-early', from);
  });
});

describe.each(KINDS)('[T06] a spoken yes to a %s: before the gate is armed', (kind) => {
  it('[T06] while the question plays, at its end and at the last instant of the guard window', () => {
    const asked = askScripted(kind);
    const { h } = asked;
    let from = h.port.messages.length;
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'not-armed', from);

    from = h.port.messages.length;
    h.tracker.finish(pendingOf(h).utteranceId ?? undefined);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'not-armed', from);

    from = h.port.messages.length;
    h.tracker.finish(pendingOf(h).utteranceId ?? undefined);
    h.scheduler.advanceBy(GUARD_MS - 1);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'not-armed', from);

    // The guard window of the reading before does not arm the new one.
    h.scheduler.advanceBy(GUARD_MS * 2);
    expect(pendingOf(h).state).toBe('reading');
    expectStillAsked(asked);
  });

  it('[T06] while an interrupted reading waits to be read again, and once: nothing more is read later', () => {
    const asked = askScripted(kind);
    const { h } = asked;
    h.scheduler.advanceBy(100);
    interruptCall(h);
    const { interruptions } = pendingOf(h);
    const from = h.port.messages.length;
    receive(h, wordsFrame('Yes.'));
    expect(resultsOf(asked)).toEqual(['not-armed']);
    expectStillAsked(asked);
    expect(pendingOf(h).interruptions).toBe(interruptions);
    expect(h.port.texts(from)).toHaveLength(2);
    h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
    expect(h.port.texts(from).filter((text) => text === READBACKS[kind])).toHaveLength(1);
  });

  it('[T06] after three interrupted readings a yes sends nothing and has the question read again', () => {
    const asked = askScripted(kind);
    const { h } = asked;
    for (let round = 0; round < 3; round += 1) {
      h.scheduler.advanceBy(100);
      interruptCall(h);
      h.scheduler.advanceBy(HOLD_WAIT_MS);
    }
    expect(pendingOf(h).utteranceId, 'the replays have stopped').toBeNull();
    const from = h.port.messages.length;
    receive(h, wordsFrame('Yes.'));
    expect(resultsOf(asked)).toEqual(['not-armed']);
    expectStillAsked(asked);
    expect(h.port.texts(from).at(-1)).toBe(READBACKS[kind]);
    // That reading can be answered like any other.
    const again = armNow(asked);
    sayInTime(again);
    expectConfirmedOnce(again);
  });

  it('[T06] on a call that cannot tell whether the question finished, a yes never counts', () => {
    const asked = askUnknown(kind);
    const { h } = asked;
    const from = h.port.messages.length;
    h.scheduler.advanceBy(3_000);
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, wordsFrame('Yes.'));
    expectAskedAgain(asked, 'uncertain', from, UNCERTAIN_LINE);
  });
});

describe.each(KINDS)('[T06] a spoken yes to a %s: what else must hold', (kind) => {
  it('[T06] nothing of a yes that did not count is kept: silence after the new reading confirms nothing, and one fresh yes confirms once', () => {
    const call = armed(kind);
    say(call, { wordsAt: 100 });
    const again = armNow(call);
    again.h.scheduler.advanceBy(3_000);
    expectStillAsked(again);
    sayInTime(again);
    expect(resultsOf(again)).toEqual(['start-unknown', 'consented']);
    expectConfirmedOnce(again);
  });

  it('[T06] nothing of a yes that did not count is kept: one fresh 1 after the new reading confirms once', () => {
    const call = armed(kind);
    say(call, { wordsAt: 100 });
    press(call.h, '1');
    expectStillAsked(call);
    const again = armNow(call);
    press(again.h, '1');
    expectConfirmedOnce(again);
  });

  it('[T06] a yes while the words before it are still being worked out: held, and the new reading ends the hold', () => {
    const call = armed(kind);
    sayInTime(call, QUESTION);
    expect(call.h.flow.speeches).toEqual([QUESTION]);
    const from = call.h.port.messages.length;
    sayInTime(call, 'Yes.', 200);
    expect(resultsOf(call).at(-1)).toBe('held');
    expectStillAsked(call);
    expect(call.h.port.texts(from)).toHaveLength(2);
    expect(call.h.port.texts(from).at(-1)).toBe(READBACKS[kind]);
    const again = armNow(call);
    press(again.h, '1');
    expect(again.h.flow.gateKeys.at(-1), 'no hold is left').toBe('consented');
    expectConfirmedOnce(again);
  });

  it('[T06] a yes after the words before it were worked out, with nothing said, confirms', () => {
    const call = armed(kind);
    call.h.flow.onSpeech = (_text, session) => {
      const latest = call.h.flow.speechTurns.at(-1);
      if (latest !== undefined) session.gate.understood(latest.turn);
    };
    sayInTime(call, QUESTION);
    sayInTime(call, 'Yes.', 200);
    expectConfirmedOnce(call);
  });

  it.each(SPEECH_PRIORITIES)(
    '[T06] a yes after another line of the call (%s) answers that line, not the question; a 1 still confirms',
    (priority) => {
      const OTHER = 'A made-up line about something else.';
      const spoken = armed(kind);
      spoken.h.session.speech.say({ priority, render: () => OTHER });
      spoken.h.scheduler.advanceBy(QUIET_MS);
      expect(spoken.h.port.texts().at(-1)).toBe(OTHER);
      const from = spoken.h.port.messages.length;
      sayInTime(spoken);
      expectAskedAgain(spoken, 'not-last-said', from);

      const pressed = armed(kind);
      pressed.h.session.speech.say({ priority, render: () => OTHER });
      pressed.h.scheduler.advanceBy(QUIET_MS);
      press(pressed.h, '1');
      expectConfirmedOnce(pressed);
    },
  );

  it('[T06] a line that waits and was not said yet does not stand between the question and a yes', () => {
    const call = armed(kind);
    call.h.scheduler.advanceBy(FIRST_START_MS);
    receive(call.h, callerSpeaks('on'));
    call.h.scheduler.advanceBy(SPOKEN_MS);
    // An alert is held while words come in. The first sign stays the report, so the start is known.
    receive(call.h, wordsFrame('ye', false));
    call.h.session.speech.say({ priority: 'alert', render: () => 'A made-up alert.' });
    settle(call.h);
    expect(call.h.port.count('A made-up alert.'), 'the alert still waits').toBe(0);
    receive(call.h, wordsFrame('Yes.'));
    expectConfirmedOnce(call);
  });

  it('[T06] a yes to a target that has changed meanwhile ends the question unconfirmed', () => {
    const call = armed(kind);
    call.target.version = (call.target.version ?? 0) + 1;
    const from = call.h.port.messages.length;
    sayInTime(call);
    expect(resultsOf(call)).toEqual(['stale']);
    expect(call.h.flow.consents).toEqual([]);
    expect(call.h.flow.reasons()).toEqual(['targetChanged']);
    expect(call.h.session.gate.pending()).toBeNull();
    expect(call.h.port.texts(from), 'the question is not read again').not.toContain(
      READBACKS[kind],
    );
  });

  it('[T06] the reasons are told in their order when more than one holds', () => {
    // Said before it could count, and after another line, to a target that has changed.
    const early = armed(kind);
    early.target.version = 99;
    early.h.session.speech.say({ priority: 'answer', render: () => 'A made-up line.' });
    settle(early.h);
    say(early, { signs: [speaking(1)], wordsAt: SPOKEN_MS });
    expect(resultsOf(early)).toEqual(['began-early']);

    const heldToo = armed(kind);
    sayInTime(heldToo, QUESTION);
    say(heldToo, { wordsAt: heldToo.h.scheduler.now() - heldToo.armedAt + 1 });
    expect(resultsOf(heldToo).at(-1)).toBe('held');

    const lastSaid = armed(kind);
    lastSaid.target.version = 99;
    lastSaid.h.session.speech.say({ priority: 'answer', render: () => 'A made-up line.' });
    settle(lastSaid.h);
    sayInTime(lastSaid);
    expect(resultsOf(lastSaid)).toEqual(['not-last-said']);
    for (const call of [early, heldToo, lastSaid]) expectStillAsked(call);
  });
});

/** What puts the end of a reading in doubt again, after the gate has armed. */
const DOUBTS = [
  ['a second closing event', callSpeaks('off')],
  ['a late report of a piece that was played', piecePlayed('Something else.')],
  ['an interrupt that names the question', cutOff('Made-up')],
] as const;

describe.each(KINDS)('[T06] a spoken yes to a %s, with the platform’s own events', (kind) => {
  function heard() {
    const asked = askOnEvents(kind);
    playOut(asked.h, READBACKS[kind]);
    asked.h.scheduler.advanceBy(GUARD_MS);
    expect(pendingOf(asked.h).state).toBe('armed');
    return { ...asked, armedAt: asked.h.scheduler.now() };
  }

  /** The caller speaks, as on live calls: the two events and then the words. */
  function speakUp({ h }: ReturnType<typeof heard>, text: string): void {
    h.scheduler.advanceBy(FIRST_START_MS);
    receive(h, callerSpeaks('on'));
    h.scheduler.advanceBy(SPOKEN_MS);
    receive(h, callerSpeaks('off'));
    h.scheduler.advanceBy(1);
    receive(h, wordsFrame(text));
  }

  it('[T06] after the question was played to its end, a yes confirms exactly once', () => {
    const call = heard();
    speakUp(call, 'Yes.');
    expect(resultsOf(call)).toEqual(['consented']);
    expectConfirmedOnce(call);
  });

  it.each(DOUBTS)(
    '[T06] %s takes the end of the question back before the yes: nothing is confirmed, and only a yes after the new reading counts',
    (_what, frame) => {
      const call = heard();
      receive(call.h, frame);
      expect(pendingOf(call.h).state).toBe('armed');
      const from = call.h.port.messages.length;
      speakUp(call, 'Yes.');
      expectAskedAgain(call, 'uncertain', from, UNCERTAIN_LINE);
      playOut(call.h, UNCERTAIN_LINE, READBACKS[kind]);
      call.h.scheduler.advanceBy(GUARD_MS);
      expect(pendingOf(call.h).state).toBe('armed');
      speakUp(call, 'Yes.');
      expectConfirmedOnce(call);
    },
  );

  it('[T06] a yes with nothing played yet, and one while the question plays, confirm nothing', () => {
    const asked = askOnEvents(kind);
    receive(asked.h, wordsFrame('Yes.'));
    expectStillAsked(asked);
    receive(asked.h, callSpeaks('on'), callerSpeaks('on'), wordsFrame('Yes.'));
    expectStillAsked(asked);
    expect(resultsOf(asked)).toHaveLength(2);
    expect(resultsOf(asked)).not.toContain('consented');
  });
});

describe.each(KINDS)('[T06] a spoken no to a %s', (kind) => {
  function expectEnded({ h, opened }: ReturnType<typeof askScripted>, from: number): void {
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings.map(({ confirmation }) => confirmation.id)).toEqual([opened.id]);
    expect(h.flow.reasons()).toEqual(['cancelled']);
    expect(h.flow.gateAnswers.at(-1)).toEqual({ result: 'cancelled', pending: null });
    expect(h.flow.speeches.filter((text) => /^no\b/i.test(text))).toEqual([]);
    expect(h.session.gate.pending()).toBeNull();
    // Nothing is read again, and a key or a yes after it confirms nothing.
    press(h, '1');
    receive(h, wordsFrame('Yes.'));
    h.scheduler.advanceBy(HOLD_WAIT_MS * 2);
    press(h, '1');
    expect(h.port.texts(from)).not.toContain(READBACKS[kind]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toHaveLength(1);
  }

  const STATES: readonly (readonly [string, () => ReturnType<typeof askScripted>])[] = [
    ['while the question plays', () => askScripted(kind)],
    [
      'in the guard window',
      () => {
        const asked = askScripted(kind);
        asked.h.tracker.finish();
        asked.h.scheduler.advanceBy(GUARD_MS - 1);
        return asked;
      },
    ],
    ['at the instant the gate armed', () => armed(kind)],
    [
      'while an interrupted reading waits to be read again',
      () => {
        const asked = askScripted(kind);
        interruptCall(asked.h);
        return asked;
      },
    ],
    [
      'after three interrupted readings',
      () => {
        const asked = askScripted(kind);
        for (let round = 0; round < 3; round += 1) {
          interruptCall(asked.h);
          asked.h.scheduler.advanceBy(HOLD_WAIT_MS);
        }
        return asked;
      },
    ],
    [
      'while the words before it are still being worked out',
      () => {
        const call = armed(kind);
        sayInTime(call, QUESTION);
        return call;
      },
    ],
    [
      'after a yes that did not count',
      () => {
        const call = armed(kind);
        say(call, { wordsAt: 10 });
        return call;
      },
    ],
    [
      'when the target has changed',
      () => {
        const call = armed(kind);
        call.target.version = 99;
        return call;
      },
    ],
  ];

  it.each(STATES)('[T06] %s ends it unconfirmed, with no known beginning needed', (_t, open) => {
    const asked = open();
    const from = asked.h.port.messages.length;
    receive(asked.h, wordsFrame('No.'));
    expectEnded(asked, from);
  });

  it('[T06] on a call that cannot tell whether the question finished, a no ends it too', () => {
    const asked = askUnknown(kind);
    receive(asked.h, wordsFrame('No, thanks.'));
    expect(asked.h.flow.reasons()).toEqual(['cancelled']);
    expect(asked.h.flow.consents).toEqual([]);
  });
});

describe.each(KINDS)('[T06] a %s is confirmed at most once', (kind) => {
  const BOTH: readonly (readonly [string, (call: Armed) => void])[] = [
    ['yes and yes', (call) => arriveTogether(call.h, wordsFrame('Yes.'), wordsFrame('Yes.'))],
    [
      'yes and 1',
      (call) => arriveTogether(call.h, wordsFrame('Yes.'), { type: 'dtmf', digit: '1' }),
    ],
    [
      '1 and yes',
      (call) => arriveTogether(call.h, { type: 'dtmf', digit: '1' }, wordsFrame('Yes.')),
    ],
    ['yes and no', (call) => arriveTogether(call.h, wordsFrame('Yes.'), wordsFrame('No.'))],
  ];

  it.each(BOTH)('[T06] %s in one instant: one confirmation', (_t, both) => {
    const call = armed(kind);
    // So late that the words must be new, whatever signs came.
    call.h.scheduler.advanceBy(YES_IS_NEW_MS);
    both(call);
    expectConfirmedOnce(call);
  });

  it('[T06] no and yes in one instant: none', () => {
    const call = armed(kind);
    call.h.scheduler.advanceBy(YES_IS_NEW_MS);
    arriveTogether(call.h, wordsFrame('No.'), wordsFrame('Yes.'));
    expect(call.h.flow.consents).toEqual([]);
    expect(call.h.flow.reasons()).toEqual(['cancelled']);
  });

  it('[T06] a yes at the instant the time to answer ends confirms nothing', () => {
    const call = armed(kind);
    receive(call.h, callerSpeaks('on'));
    const left = call.opened.expiresAt - call.h.scheduler.now();
    call.h.scheduler.advanceBy(left);
    receive(call.h, wordsFrame('Yes.'));
    expect(call.h.flow.consents).toEqual([]);
    expect(call.h.flow.reasons()).toEqual(['expired']);
    expect(call.h.session.gate.pending()).toBeNull();
  });
});

describe('[T06] what is no answer', () => {
  it.each(['Yes', 'Yes.', 'Go ahead'])('[T06] the partial prompt "%s" is never a yes', (text) => {
    for (const kind of KINDS) {
      const call = armed(kind);
      call.h.scheduler.advanceBy(YES_IS_NEW_MS);
      receive(call.h, wordsFrame(text, false));
      receive(call.h, wordsFrame(text, false));
      expectStillAsked(call);
      expect(resultsOf(call)).toEqual([]);
      expect(pendingOf(call.h).state).toBe('armed');
    }
  });

  it('[T06] the partial prompt "No" ends nothing', () => {
    const call = armed('draft');
    receive(call.h, wordsFrame('No', false));
    expectStillAsked(call);
  });

  it.each([
    'Yes, but wait.',
    'Yes?',
    'Okay.',
    'Yes. No.',
    'One.',
    'Approve it.',
    'Yes, approve it.',
  ])('[T06] "%s" confirms and ends nothing, and is worked out as other words are', (text) => {
    for (const kind of KINDS) {
      const call = armed(kind);
      sayInTime(call, text);
      expectStillAsked(call);
      expect(call.h.flow.speeches).toEqual([text]);
    }
  });

  it('[T06] while speech interpretation is paused a yes and a no do nothing, and a 1 still confirms', () => {
    const h = buildWith(() => createScriptedPlaybackTracker(), { readsAnswers: true });
    h.flow.onKey = (key, session) => {
      pauseOnStar(key, session);
      if (key === '#') session.gate.begin(draftRequest(h.scheduler, { readback: READBACKS.draft }));
    };
    h.session.start();
    settle(h);
    press(h, '*', '#');
    expect(h.session.paused()).toBe(true);
    arm(h);
    h.scheduler.advanceBy(YES_IS_NEW_MS);
    receive(h, wordsFrame('No.'), wordsFrame('Yes.'));
    expect(h.flow.gateAnswers).toEqual([]);
    expect(h.flow.speeches).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    expect(pendingOf(h).state).toBe('armed');
    press(h, '1');
    expect(h.flow.consents).toHaveLength(1);
  });

  it('[T06] on a session that was given no way to read answers, a yes and a no are ordinary words', () => {
    const h = scriptedHarness();
    h.flow.onStarted = (session) => {
      session.gate.begin(draftRequest(h.scheduler, { readback: READBACKS.draft }));
    };
    h.session.start();
    arm(h);
    h.scheduler.advanceBy(YES_IS_NEW_MS);
    receive(h, wordsFrame('Yes.'), wordsFrame('No.'));
    expect(h.flow.speeches).toEqual(['Yes.', 'No.']);
    expect(h.flow.gateAnswers).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    expect(h.flow.endings).toEqual([]);
  });

  it('[T06] with nothing pending a yes and a no are ordinary words', () => {
    const h = buildWith(() => createScriptedPlaybackTracker(), { readsAnswers: true });
    h.session.start();
    settle(h);
    receive(h, wordsFrame('Yes.'), wordsFrame('No.'));
    expect(h.flow.speeches).toEqual(['Yes.', 'No.']);
    expect(h.flow.gateAnswers).toEqual([]);
    expect(h.flow.consents).toEqual([]);
  });
});

describe('[T06] the log of a spoken answer', () => {
  it('[T06] holds fixed words for the answer and the result, never what was said, how it began or when', () => {
    // Words of the closed list that no fixed line of the log holds.
    const RESULTS: readonly (readonly [string, (call: Armed) => void])[] = [
      ['consented', (call) => sayInTime(call, 'Yeah, go ahead.')],
      [
        'began-early',
        (call) => say(call, { text: 'Yeah, go ahead.', signs: [speaking(1)], wordsAt: SPOKEN_MS }),
      ],
      ['start-unknown', (call) => say(call, { text: 'Yeah, go ahead.', wordsAt: 1_000 })],
      ['cancelled', (call) => say(call, { text: 'Nope.', wordsAt: 1_000 })],
    ];
    for (const [result, act] of RESULTS) {
      const call = armed('draft');
      const before = call.h.log.lines.length;
      act(call);
      expect(resultsOf(call)).toEqual([result]);
      const logged = call.h.log.lines.slice(before).join('\n');
      const lines = call.h.log
        .records()
        .slice(before)
        .filter((line) => 'answer' in line);
      expect(lines.map((line) => [line['answer'], line['result']])).toEqual([
        [result === 'cancelled' ? 'no' : 'yes', result],
      ]);
      expect(logged).not.toMatch(/yeah|go ahead|nope/i);
      expect(lines.map((line) => line['event'])).toEqual(['spokenAnswer']);
      const known = new Set([
        'event',
        'level',
        'time',
        'pid',
        'hostname',
        'msg',
        'call',
        'answer',
        'result',
      ]);
      for (const line of lines) {
        expect(Object.keys(line).filter((key) => !known.has(key))).toEqual([]);
      }
    }
  });
});
