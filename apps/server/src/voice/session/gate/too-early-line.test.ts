import { describe, expect, it } from 'vitest';

import { createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  MAX_INTERRUPTED_READBACKS,
  MAX_UNCERTAIN_READINGS,
  type GateAnswerResult,
  type SpeechStart,
} from '../types.js';
import {
  GUARD_MS,
  QUIET_MS,
  SUBJECTS,
  WITHHELD,
  gateHarness,
  type GateHarness,
  type GateHarnessOptions,
  type Subject,
} from './test-support.js';

/*
 * Which line the caller hears before the question comes again for a clear yes that did not count
 * (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06): that the yes may have come too early,
 * where it came over the reading or may have been begun before the question was over, and that
 * nothing came of it yet everywhere else. Every line is written out here, for a request to send and
 * for one to withdraw, each read as a call reads it: the question, and then how to answer it.
 */

const READING: Readonly<Record<Subject, string>> = {
  draft:
    'Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.',
  withdrawal:
    'Do you want to withdraw your request for tea? Please say yes to withdraw it, or no to keep it.',
};
const TOO_EARLY: Readonly<Record<Subject, string>> = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
};
const NOT_YET: Readonly<Record<Subject, string>> = {
  draft: 'Nothing was sent yet. Let me ask again.',
  withdrawal: 'Your request was not withdrawn yet. Let me ask again.',
};
const UNCERTAIN: Readonly<Record<Subject, string>> = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  withdrawal:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
};
const CANNOT_TELL: Readonly<Record<Subject, string>> = {
  draft:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  withdrawal:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
};
const STOPPED: Readonly<Record<Subject, string>> = {
  draft:
    'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  withdrawal:
    'The message was interrupted three times, so your request was not withdrawn. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
};

/** A confirmation whose reading has just been sent. */
function asked(subject: Subject, options: GateHarnessOptions = {}): GateHarness {
  const h = gateHarness(subject, { words: () => READING[subject], ...options });
  h.begin();
  expect(h.fresh()).toEqual([READING[subject]]);
  return h;
}

/** The same, heard to its end, with the guard window over. */
function armed(subject: Subject): GateHarness {
  const h = asked(subject);
  h.heardToTheEnd();
  return h;
}

const began = (start: SpeechStart) => ({ began: (): SpeechStart => start });

/** The caller cuts the reading off as often as it is read again, and hears that it is not any more. */
function stopReplays(h: GateHarness): void {
  for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
    h.gate.interrupted('utteranceEnded');
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh()).toEqual([
      cut < MAX_INTERRUPTED_READBACKS ? READING[h.subject] : STOPPED[h.subject],
    ]);
  }
}

/** A way for a yes not to count: what it finds, and what the gate makes of it. */
interface Case {
  readonly name: string;
  readonly result: GateAnswerResult;
  readonly yes: (subject: Subject) => readonly [GateHarness, GateAnswerResult];
}

/** A yes after the reading was heard to its end and this happened. */
const afterwards =
  (happens: (h: GateHarness) => void, given?: Parameters<GateHarness['reply']>[1]): Case['yes'] =>
  (subject) => {
    const h = armed(subject);
    happens(h);
    return [h, h.reply('yes', given)];
  };

/** A yes to a reading that is not known to have been heard to its end. */
const over =
  (happens: (h: GateHarness) => void, options?: GateHarnessOptions): Case['yes'] =>
  (subject) => {
    const h = asked(subject, options);
    happens(h);
    return [h, h.reply('yes')];
  };

const each = (cases: readonly Case[]) =>
  SUBJECTS.flatMap((subject) => cases.map((row) => ({ subject, ...row })));

const nothing = (): void => undefined;

describe('[T06] a yes that may have come too early hears that, and then the question', () => {
  const CASES: readonly Case[] = [
    {
      name: 'begun before the moment from which a yes counts',
      result: 'began-early',
      yes: afterwards(nothing, began('early')),
    },
    {
      name: 'with no way to tell when it was begun',
      result: 'start-unknown',
      yes: afterwards(nothing, began('unknown')),
    },
    {
      name: 'while the reading still plays',
      result: 'not-armed',
      yes: over((h) => {
        h.know('not-finished');
      }),
    },
    {
      name: 'to a reading that was cut off, found only as the yes comes',
      result: 'not-armed',
      yes: over((h) => {
        h.know('interrupted');
      }),
    },
    {
      name: 'to a reading reported as cut off, which waits to be read again',
      result: 'not-armed',
      yes: over((h) => {
        h.report('interrupted');
        expect(h.current().utteranceId).toBeNull();
      }),
    },
    {
      name: 'which itself cut the reading off, on a call that has told something of a reading',
      result: 'not-armed',
      yes: over((h) => {
        h.know('not-finished');
        h.gate.interrupted('speaking');
      }),
    },
    {
      name: 'which itself cut the reading off, on a call that tells nothing of its readings',
      result: 'not-armed',
      yes: over(
        (h) => {
          h.gate.interrupted('speaking');
        },
        { tracker: createFailClosedPlaybackTracker() },
      ),
    },
    {
      name: 'at the beginning of the guard window',
      result: 'not-armed',
      yes: over((h) => {
        h.report('finished');
      }),
    },
    {
      name: 'at the last moment of the guard window',
      result: 'not-armed',
      yes: over((h) => {
        h.report('finished');
        h.scheduler.advanceBy(GUARD_MS - 1);
      }),
    },
  ];

  it.each(each(CASES))('[T06] $subject, $name ($result)', ({ subject, result, yes }) => {
    const [h, given] = yes(subject);
    expect(given).toBe(result);
    expect(h.fresh()).toEqual([TOO_EARLY[subject], READING[subject]]);
    expect(h.over, 'nothing was sent or withdrawn').toEqual([]);
  });
});

describe('[T06] a yes that did not count for another reason hears that nothing came of it yet, and then the question', () => {
  const CASES: readonly Case[] = [
    {
      name: 'while earlier words are open',
      result: 'held',
      yes: afterwards((h) => {
        h.gate.heard(h.turn());
      }),
    },
    {
      name: 'once something else was said',
      result: 'not-last-said',
      yes: afterwards((h) => {
        h.sayOther();
      }),
    },
    {
      name: 'as something else is said while the target is read',
      result: 'not-last-said',
      yes: afterwards((h) => {
        h.onTargetRead = () => {
          h.onTargetRead = nothing;
          h.sayOther();
        };
      }),
    },
    {
      name: 'as the question is read again and heard while the target is read',
      result: 'not-armed',
      yes: afterwards((h) => {
        h.onTargetRead = () => {
          h.onTargetRead = nothing;
          expect(h.gate.key('7')).toBe('repeating');
          h.heardToTheEnd();
        };
      }),
    },
    {
      name: 'once the caller was told that it is not read again by itself',
      result: 'not-armed',
      yes: over((h) => {
        h.know('not-finished');
        stopReplays(h);
      }),
    },
  ];

  it.each(each(CASES))('[T06] $subject, $name ($result)', ({ subject, result, yes }) => {
    const [h, given] = yes(subject);
    expect(given).toBe(result);
    expect(h.fresh()).toEqual([NOT_YET[subject], READING[subject]]);
    expect(h.over, 'nothing was sent or withdrawn').toEqual([]);
  });

  it.each(SUBJECTS)(
    '[T06] %s, while the question has no words, and also when it has been cut off since',
    (subject) => {
      for (const cut of [false, true]) {
        const h = asked(subject);
        h.readable = false;
        expect(h.gate.key('7')).toBe('discarded');
        const turn = h.turn();
        h.gate.heard(turn);
        h.gate.understood(turn, 'asked');
        expect(h.fresh()).toEqual([WITHHELD]);
        if (cut) h.gate.interrupted('speaking');
        expect(h.reply('yes')).toBe('not-armed');
        expect(h.fresh()).toEqual([NOT_YET[subject], WITHHELD]);
        expect(h.over).toEqual([]);
      }
    },
  );

  it.each(SUBJECTS)('[T06] %s, a 1 while words of the caller are open', (subject) => {
    const h = armed(subject);
    h.gate.heard(h.turn());
    expect(h.gate.key('1')).toBe('held');
    expect(h.fresh()).toEqual([NOT_YET[subject], READING[subject]]);
    expect(h.over).toEqual([]);
  });
});

describe('[T06] where it cannot be told whether the reading was heard, a yes hears that, and never that it came too early', () => {
  const CASES: readonly Case[] = [
    {
      name: 'while the message may still be playing',
      result: 'uncertain',
      yes: over((h) => {
        h.know('unknown');
      }),
    },
    {
      name: 'on a call that tells nothing of its readings',
      result: 'uncertain',
      yes: over(nothing, { tracker: createFailClosedPlaybackTracker() }),
    },
    {
      name: 'once the end of the reading was taken back, whenever the yes was begun',
      result: 'uncertain',
      yes: afterwards((h) => {
        h.know('unknown');
      }, began('early')),
    },
  ];

  it.each(each(CASES))('[T06] $subject, $name ($result)', ({ subject, result, yes }) => {
    const [h, given] = yes(subject);
    expect(given).toBe(result);
    expect(h.fresh()).toEqual([UNCERTAIN[subject], READING[subject]]);
    expect(h.over).toEqual([]);
  });

  it.each(SUBJECTS)(
    '[T06] %s: once the gate has given up, a yes over the reading or after it hears why nothing can come of it, and no question follows',
    (subject) => {
      const h = asked(subject, { tracker: createFailClosedPlaybackTracker() });
      expect(MAX_UNCERTAIN_READINGS).toBe(2);
      for (const cutsOff of [true, false]) {
        if (cutsOff) h.gate.interrupted('speaking');
        expect(h.reply('yes')).toBe(cutsOff ? 'not-armed' : 'uncertain');
        expect(h.fresh()).toEqual([(cutsOff ? TOO_EARLY : UNCERTAIN)[subject], READING[subject]]);
      }
      h.gate.interrupted('speaking');
      for (let more = 0; more < 3; more += 1) {
        expect(h.reply('yes')).toBe('not-armed');
        expect(h.fresh()).toEqual([CANNOT_TELL[subject]]);
      }
      expect(h.over).toEqual([]);
    },
  );
});

it('[T06] the line takes nothing from the question after it: a yes to that reading, heard to its end, counts', () => {
  for (const subject of SUBJECTS) {
    const h = armed(subject);
    expect(h.reply('yes', began('early'))).toBe('began-early');
    expect(h.gate.key('1'), 'a 1 before it was heard').toBe('discarded');
    expect(h.fresh()).toEqual([TOO_EARLY[subject], READING[subject]]);
    h.heardToTheEnd();
    expect(h.reply('yes')).toBe('consented');
    expect(h.over).toEqual(['consented']);
  }
});
