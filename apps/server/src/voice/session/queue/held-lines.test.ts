import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import { createScriptedPlaybackTracker } from '../playback/index.js';
import type { ScriptedPlaybackTracker, SpeechPriority, Utterance, UtteranceId } from '../types.js';
import { createSpeechQueue, type CallSpeechQueue, type SayOptions } from './speech-queue.js';

/*
 * What the call says by itself while a question waits for its yes: an alert, the correction of a value
 * already said and a line of the reading stay in the speech queue until the confirmation is over, hold
 * up nothing else there, and are worded anew then (docs/TEST_PLAN.md, T05, T06 and T13). What the
 * reading adds to that is in `reading-line.test.ts`.
 */

const COALESCE_MS = 750;
const QUIET_MS = 1_500;
const LONG_MS = 60_000;

interface Fixture {
  readonly queue: CallSpeechQueue;
  readonly scheduler: FakeScheduler;
  readonly tracker: ScriptedPlaybackTracker;
  readonly capture: LineCapture;
  /** What the gate says of a pending confirmation; a throw is a gate that cannot be read. */
  waits: () => boolean;
  /** How often the gate was asked. */
  asked: number;
  say(line: Partial<Utterance> & { readonly text?: string }, options?: SayOptions): UtteranceId;
  /** The confirmation is over, as the gate and then the session say it. */
  over(): void;
  tokens(): string[];
  /** The words sent once everything that is due now has gone. */
  sent(): string[];
  /** The warnings about a line without words. */
  warned(): readonly unknown[];
}

function fixture(): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const tracker = createScriptedPlaybackTracker();
  const capture = createLineCapture();
  const messages: OutboundRelayMessage[] = [];
  const f: Fixture = {
    queue: createSpeechQueue({
      port: { open: true, send: (message) => messages.push(message) > 0, close: () => undefined },
      outbound: relayMessages.outbound,
      clock: scheduler,
      scheduler,
      tracker,
      logger: createLogger({ destination: capture.destination }),
      coalesceMs: COALESCE_MS,
      quietMs: QUIET_MS,
      confirmationWaits: () => {
        f.asked += 1;
        return f.waits();
      },
    }),
    scheduler,
    tracker,
    capture,
    waits: () => false,
    asked: 0,
    say: ({ text = '', ...line }, options) =>
      f.queue.say({ priority: 'answer', render: () => text, ...line }, options),
    over: () => {
      f.waits = () => false;
      f.queue.confirmationOver();
    },
    tokens: () => messages.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
    sent: () => {
      scheduler.advanceBy(0);
      return f.tokens();
    },
    warned: () => capture.records().filter((record) => record.event === 'speechRenderEmpty'),
  };
  f.queue.start();
  return f;
}

const pending = (): boolean => true;
const unread = (): boolean => {
  throw new Error('the gate failed');
};

const QUESTION = 'Ask the cashier to change two packets of instant coffee to one?';
const TOTAL = 'Your current total is one thousand five hundred forty rupees.';

interface Kind {
  readonly name: string;
  readonly line: {
    readonly priority: SpeechPriority;
    readonly corrects?: boolean;
    readonly byItself?: boolean;
  };
}

const ALERT: Kind = { name: 'an alert', line: { priority: 'alert' } };
const CORRECTION: Kind = { name: 'a correction', line: { priority: 'alert', corrects: true } };
const IN_PAUSE: Kind = {
  name: 'a correction while speech is paused, queued as an answer',
  line: { priority: 'answer', corrects: true },
};
const READING: Kind = { name: 'a line of the reading', line: { priority: 'reading' } };
const BY_ITSELF: readonly Kind[] = [ALERT, CORRECTION, IN_PAUSE, READING];

/** An answer and an outcome that the call says by itself (`Utterance.byItself`), and no correction. */
const ITS_ANSWER: Kind = {
  name: 'an answer that the call says by itself',
  line: { priority: 'answer', byItself: true },
};
const ITS_OUTCOME: Kind = {
  name: 'an outcome that the call says by itself',
  line: { priority: 'outcome', byItself: true },
};
const MARKED: readonly Kind[] = [ITS_ANSWER, ITS_OUTCOME];
const ALL_THAT_WAIT: readonly Kind[] = [...BY_ITSELF, ...MARKED];

describe('[T05][T06][F05] what the call says by itself waits while a confirmation is pending', () => {
  it.each(ALL_THAT_WAIT)(
    '[T05][T06][F05] $name waits as long as the question does, with no timer of its own, and goes once that is over, after what is said to the answer',
    ({ line }) => {
      const f = fixture();
      f.waits = pending;
      f.say({ ...line, text: TOTAL });
      f.say({ text: QUESTION }, { gate: true });
      expect(f.sent()).toEqual([QUESTION]);
      expect(f.scheduler.pendingCount()).toBe(0);
      f.scheduler.advanceBy(LONG_MS);
      expect(f.tokens()).toEqual([QUESTION]);
      expect(f.queue.waiting()).toBe(1);

      f.waits = () => false;
      f.say({ text: 'Sending your request.' });
      f.queue.confirmationOver();
      f.say({ priority: 'outcome', text: 'It is on the cashier’s screen.' });
      expect(f.sent().slice(1)).toEqual([
        'It is on the cashier’s screen.',
        'Sending your request.',
        TOTAL,
      ]);
      expect(f.queue.waiting()).toBe(0);
    },
  );

  it.each(ALL_THAT_WAIT)(
    '[T05][T06][F05] $name goes on waiting when the confirmation is replaced by another at once',
    ({ line }) => {
      const f = fixture();
      f.waits = pending;
      f.say({ ...line, text: TOTAL });
      f.sent();
      // The gate has the next one pending by the time the session says that the last one is over.
      f.queue.confirmationOver();
      f.say({ text: QUESTION }, { gate: true });
      f.scheduler.advanceBy(LONG_MS);
      expect(f.tokens()).toEqual([QUESTION]);
      f.over();
      expect(f.sent()).toEqual([QUESTION, TOTAL]);
    },
  );

  it.each([ALERT, CORRECTION, READING])(
    '[T06][F05] $name waits for the quiet after the spoken answer, as it does after any words of the caller',
    ({ line }) => {
      const f = fixture();
      f.waits = pending;
      f.say({ ...line, text: TOTAL });
      f.sent();
      f.queue.callerSpoke(true);
      f.over();
      f.say({ text: 'Sending your request.' });
      f.scheduler.advanceBy(QUIET_MS - 1);
      expect(f.tokens()).toEqual(['Sending your request.']);
      f.scheduler.advanceBy(1);
      expect(f.tokens()).toEqual(['Sending your request.', TOTAL]);
    },
  );

  it('[T06][F05] never held: a safety line, an outcome, an answer, an aside and every line of the gate, marked as a correction or not', () => {
    const f = fixture();
    f.waits = pending;
    for (const corrects of [false, true]) {
      const as = corrects ? 'marked' : 'plain';
      f.say({ priority: 'safety', text: `safety, ${as}`, corrects });
      f.say({ priority: 'outcome', text: `outcome, ${as}`, corrects });
      f.say({ priority: 'answer', text: `gate, ${as}`, corrects }, { gate: true });
    }
    f.say({ text: 'answer' });
    f.say({ text: 'One moment.' }, { aside: true });
    expect(f.sent()).toEqual([
      'safety, plain',
      'safety, marked',
      'outcome, plain',
      'outcome, marked',
      'gate, plain',
      'gate, marked',
      'answer',
      'One moment.',
    ]);
  });

  it('[T05][T06][F05] with nothing pending each goes as ever, and the gate is asked before the words and again after them', () => {
    for (const { name, line } of BY_ITSELF) {
      const f = fixture();
      const order: string[] = [];
      f.waits = () => {
        order.push('asked');
        return false;
      };
      f.say({
        ...line,
        render: () => {
          order.push('worded');
          return TOTAL;
        },
      });
      expect(f.sent(), name).toEqual([TOTAL]);
      expect(order, name).toEqual(['asked', 'worded', 'asked']);
      f.say({ text: 'An answer.' });
      f.sent();
      expect(f.asked, 'nothing is asked for an answer').toBe(2);
    }
  });
});

describe('[T06][F05] a line that waits for a confirmation holds up nothing behind it', () => {
  it.each(ALL_THAT_WAIT)(
    '[T06][F05] $name, queued first: a reading of the question, an answer to a key, an outcome and a safety line go past it',
    ({ line }) => {
      const f = fixture();
      f.waits = pending;
      f.say({ ...line, text: TOTAL });
      f.sent();
      f.say({ text: QUESTION }, { gate: true });
      expect(f.sent()).toEqual([QUESTION]);
      f.say({ text: 'That key does nothing here.', coalesceKey: 'key' });
      f.scheduler.advanceBy(COALESCE_MS);
      f.say({ priority: 'outcome', text: 'The cashier approved it.' });
      f.sent();
      f.say({ priority: 'safety', text: 'Current bill details are unavailable.' });
      f.sent();
      f.say({ text: QUESTION }, { gate: true });
      expect(f.sent()).toEqual([
        QUESTION,
        'That key does nothing here.',
        'The cashier approved it.',
        'Current bill details are unavailable.',
        QUESTION,
      ]);
      expect(f.queue.waiting()).toBe(1);
    },
  );

  it('[T06][F05] so does an interrupted outcome that is said again in the next quiet', () => {
    const f = fixture();
    f.say({ priority: 'outcome', text: 'The cashier approved it.' });
    f.sent();
    f.waits = pending;
    for (const { line } of BY_ITSELF) f.say({ ...line, text: TOTAL });
    f.queue.callerInterrupted();
    f.scheduler.advanceBy(LONG_MS);
    expect(f.tokens()).toEqual(['The cashier approved it.', 'The cashier approved it.']);
    expect(f.queue.waiting()).toBe(BY_ITSELF.length);
  });

  it('[T05][T06][F05] all of them together go in their places once the confirmation is over', () => {
    const f = fixture();
    f.waits = pending;
    f.say({ priority: 'reading', text: 'reading' });
    f.say({ priority: 'alert', text: 'alert' });
    f.say({ priority: 'alert', corrects: true, text: 'correction' });
    f.say({ priority: 'answer', corrects: true, text: 'correction as an answer' });
    f.sent();
    f.over();
    f.say({ text: 'an answer' });
    expect(f.sent()).toEqual([
      'an answer',
      'correction as an answer',
      'alert',
      'correction',
      'reading',
    ]);
  });

  it('[T13][F05] a correction queued as an answer goes after every other answer, also with nothing pending and a question back said again', () => {
    const f = fixture();
    const asked = f.say({ text: 'Do you mean instant coffee?', asksBack: true });
    f.sent();
    f.say({ priority: 'answer', corrects: true, text: TOTAL });
    f.say({ text: 'Your request was cancelled.' });
    f.queue.platformError();
    expect(f.sent().slice(1)).toEqual([
      'Do you mean instant coffee?',
      'Your request was cancelled.',
      TOTAL,
    ]);
    expect(asked).toBeTypeOf('string');
  });
});

describe('[T06][T13][F05] a gate that cannot say whether a confirmation is pending', () => {
  it.each([CORRECTION, IN_PAUSE, ...MARKED])(
    '[T13][F05] $name is said, also past an alert and a line of the reading that wait',
    ({ line }) => {
      const f = fixture();
      f.waits = unread;
      f.say({ priority: 'reading', text: 'Tea.' });
      f.say({ priority: 'alert', text: 'Coffee changed.' });
      f.say({ ...line, text: TOTAL });
      expect(f.sent()).toEqual([TOTAL]);
      f.scheduler.advanceBy(LONG_MS);
      expect(f.tokens()).toEqual([TOTAL]);
      expect(f.queue.waiting()).toBe(2);
    },
  );

  it.each([ALERT, READING])(
    '[T06][F05] $name waits, and goes by itself once the gate can say that nothing is pending',
    ({ line }) => {
      const f = fixture();
      f.waits = unread;
      f.say({ ...line, text: 'Tea.' });
      f.scheduler.advanceBy(LONG_MS);
      expect(f.tokens()).toEqual([]);
      // No confirmation ends here, so nobody tells the queue: it asks the gate again itself.
      f.waits = () => false;
      f.scheduler.advanceBy(QUIET_MS);
      expect(f.tokens()).toEqual(['Tea.']);
      expect(f.scheduler.pendingCount()).toBe(0);
    },
  );

  it('[T06][F05] and it goes on waiting when the gate then says that one is pending', () => {
    const f = fixture();
    f.waits = unread;
    f.say({ ...ALERT.line, text: 'Tea.' });
    f.sent();
    f.waits = pending;
    f.scheduler.advanceBy(LONG_MS);
    expect(f.tokens()).toEqual([]);
    expect(f.scheduler.pendingCount(), 'the session says when that is over').toBe(0);
  });

  it('[T13][F05] a gate that fails only as it is asked for the second time holds no correction either', () => {
    const f = fixture();
    f.waits = () => {
      if (f.asked % 2 === 0) throw new Error('the gate failed');
      return false;
    };
    f.say({ ...CORRECTION.line, text: TOTAL });
    expect(f.sent()).toEqual([TOTAL]);
    f.say({ ...ALERT.line, text: 'Tea.' });
    expect(f.sent()).toEqual([TOTAL]);
    expect(f.queue.waiting()).toBe(1);
  });
});

describe('[T05][T06][F05] a confirmation that begins while a line is being worded', () => {
  it.each(ALL_THAT_WAIT)(
    '[T05][T06][F05] $name is not sent with the words it has: it stays in its place, and is worded anew later',
    ({ line }) => {
      const f = fixture();
      let wordings = 0;
      f.say({
        ...line,
        render: () => {
          wordings += 1;
          if (wordings === 1) {
            f.waits = pending;
            f.say({ text: QUESTION }, { gate: true });
            f.say({ ...line, text: 'queued meanwhile' });
          }
          return `wording ${wordings === 1 ? 'one' : 'two'}`;
        },
      });
      f.say({ ...line, text: 'queued after it' });
      expect(f.sent()).toEqual([QUESTION]);
      expect(f.queue.waiting()).toBe(3);
      f.over();
      expect(f.sent()).toEqual([QUESTION, 'wording two', 'queued after it', 'queued meanwhile']);
    },
  );
});

describe('[T05][T06][F05] whoever queued a line is told that it is held back', () => {
  it.each(ALL_THAT_WAIT)(
    '[T05][T06][F05] $name: each time it is passed over, before and after it had words, and never for a line that goes',
    ({ line }) => {
      const f = fixture();
      const events: string[] = [];
      let begins = false;
      const told: Partial<Utterance> = {
        ...line,
        render: () => {
          events.push('worded');
          if (begins) f.waits = pending;
          return TOTAL;
        },
        heldBack: () => {
          events.push('held');
        },
      };
      f.say(told);
      f.sent();
      expect(events.splice(0), 'nothing pending').toEqual(['worded']);

      f.waits = pending;
      f.say(told);
      f.sent();
      f.say({ text: QUESTION }, { gate: true });
      f.sent();
      expect(events.splice(0), 'passed over twice, and never worded').toEqual(['held', 'held']);

      begins = true;
      f.over();
      f.sent();
      expect(events.splice(0), 'worded, and not sent').toEqual(['worded', 'held']);
      begins = false;
      f.over();
      f.sent();
      expect(events).toEqual(['worded']);
      expect(f.tokens()).toEqual([TOTAL, QUESTION, TOTAL]);
    },
  );

  it('[T05][T06][F05] with several that wait, each of them is told, whatever stands before it', () => {
    const f = fixture();
    const held: string[] = [];
    f.waits = pending;
    for (const { name, line } of BY_ITSELF) {
      f.say({
        ...line,
        text: TOTAL,
        heldBack: () => {
          held.push(name);
        },
      });
    }
    f.sent();
    expect(held.sort()).toEqual(BY_ITSELF.map(({ name }) => name).sort());
  });

  it('[T06][F05] one that throws changes nothing: the line waits, and what is behind it goes', () => {
    const f = fixture();
    f.waits = pending;
    f.say({
      ...IN_PAUSE.line,
      text: TOTAL,
      heldBack: () => {
        throw new Error('the report failed');
      },
    });
    f.say({ priority: 'alert', text: 'Coffee changed.' });
    f.say({ text: QUESTION }, { gate: true });
    expect(f.sent()).toEqual([QUESTION]);
    f.over();
    expect(f.sent()).toEqual([QUESTION, TOTAL, 'Coffee changed.']);
  });

  it('[T05][F03] an alert whose coalescing window or quiet window outlasts the confirmation was not held by it', () => {
    const f = fixture();
    let held = 0;
    const alert: Partial<Utterance> = {
      ...ALERT.line,
      heldBack: () => {
        held += 1;
      },
    };
    f.waits = pending;
    f.say({ ...alert, text: 'Coffee changed.', coalesceKey: 'line:1' });
    f.say({ text: QUESTION }, { gate: true });
    f.scheduler.advanceBy(COALESCE_MS - 1);
    f.over();
    f.scheduler.advanceBy(1);
    expect(f.tokens()).toEqual([QUESTION, 'Coffee changed.']);

    f.queue.callerSpoke(true);
    f.waits = pending;
    f.say({ ...alert, text: 'Tea changed.' });
    f.scheduler.advanceBy(QUIET_MS - 1);
    f.over();
    f.scheduler.advanceBy(1);
    expect(f.tokens()).toEqual([QUESTION, 'Coffee changed.', 'Tea changed.']);
    expect(held).toBe(0);
  });
});

describe('[T05][F03] a held line with nothing left to tell', () => {
  it.each([ALERT, CORRECTION, IN_PAUSE, ...MARKED])(
    '[T05][F03] $name that was held and gives no words is dropped with no warning, and the next line goes',
    ({ line }) => {
      const f = fixture();
      f.waits = pending;
      f.say({ ...line });
      f.say({ ...line, text: 'Tea changed.' });
      f.sent();
      f.over();
      expect(f.sent()).toEqual(['Tea changed.']);
      expect(f.warned()).toEqual([]);
      expect(f.queue.waiting()).toBe(0);
    },
  );

  it('[T05][F03] an alert that was never held still warns, a correction never does, and words that are none always warn', () => {
    const f = fixture();
    f.say({ ...CORRECTION.line });
    f.say({ ...IN_PAUSE.line });
    f.sent();
    expect(f.warned()).toEqual([]);
    f.say({ ...ALERT.line });
    f.sent();
    expect(f.warned()).toHaveLength(1);
    f.waits = pending;
    f.say({ ...CORRECTION.line, render: () => undefined as unknown as string });
    f.sent();
    f.over();
    f.sent();
    expect(f.warned()).toHaveLength(2);
  });

  it('[T05][F03] a line queued in the place of one that was held goes like any other, and is dropped with no warning when nothing is left to tell', () => {
    const f = fixture();
    f.say({ ...ALERT.line, text: 'Coffee changed.', coalesceKey: 'line:1', heldBefore: true });
    f.scheduler.advanceBy(COALESCE_MS - 1);
    expect(f.tokens()).toEqual([]);
    f.scheduler.advanceBy(1);
    expect(f.tokens(), 'its window is as long as ever').toEqual(['Coffee changed.']);

    f.waits = pending;
    f.say({ ...ALERT.line, text: 'Tea changed.', heldBefore: true });
    f.scheduler.advanceBy(LONG_MS);
    expect(f.tokens(), 'and it is held like any other').toEqual(['Coffee changed.']);
    f.over();
    f.say({ ...ALERT.line, heldBefore: true });
    expect(f.sent()).toEqual(['Coffee changed.', 'Tea changed.']);
    expect(f.warned()).toEqual([]);
    expect(f.queue.waiting()).toBe(0);
  });

  it('[T05][T12][F03] so is the copy of a held line after a platform error; the copy of one that was never held warns as ever', () => {
    for (const held of [true, false]) {
      const f = fixture();
      let words = TOTAL;
      if (held) f.waits = pending;
      f.say({ ...ALERT.line, render: () => words });
      f.sent();
      if (held) f.over();
      expect(f.sent()).toEqual([TOTAL]);
      words = '';
      f.queue.platformError();
      expect(f.sent()).toEqual([TOTAL]);
      expect(f.warned(), held ? 'held' : 'never held').toHaveLength(held ? 0 : 1);
    }
  });
});

describe('[T05][T06][F05] what else happens to a line while it is held', () => {
  it.each(ALL_THAT_WAIT)(
    '[T05][T06][F05] $name taken back then never goes, and nothing is left behind',
    ({ line }) => {
      const f = fixture();
      f.waits = pending;
      const id = f.say({ ...line, text: TOTAL });
      f.sent();
      expect(f.queue.cancel(id)).toBe(true);
      f.over();
      f.scheduler.advanceBy(LONG_MS);
      expect(f.tokens()).toEqual([]);
      expect(f.scheduler.pendingCount()).toBe(0);
    },
  );

  it('[T05][F03] an outcome about the same write takes the place of an alert that is held, and goes at once', () => {
    const f = fixture();
    f.waits = pending;
    f.say({ ...ALERT.line, text: 'Coffee changed.', coalesceKey: 'line:1' });
    f.scheduler.advanceBy(LONG_MS);
    f.say({
      priority: 'outcome',
      text: 'Your bill now shows one packet.',
      coalesceKey: 'line:1',
    });
    f.scheduler.advanceBy(COALESCE_MS);
    expect(f.tokens()).toEqual(['Your bill now shows one packet.']);
    f.over();
    f.scheduler.advanceBy(LONG_MS);
    expect(f.tokens()).toEqual(['Your bill now shows one packet.']);
  });

  it('[T05][F03] a pause holds an alert as ever; a confirmation that is over by then no longer does', () => {
    const f = fixture();
    f.waits = pending;
    f.say({ ...ALERT.line, text: 'Coffee changed.' });
    f.sent();
    f.queue.setPaused(true);
    f.over();
    f.scheduler.advanceBy(LONG_MS);
    expect(f.tokens()).toEqual([]);
    f.queue.setPaused(false);
    expect(f.sent()).toEqual(['Coffee changed.']);
  });

  it.each([ALERT, CORRECTION, IN_PAUSE, ...MARKED])(
    '[T06][T12][F05] the copy of $name after a platform error waits for the confirmation too, and whoever queued the line is told',
    ({ line }) => {
      const f = fixture();
      let held = 0;
      f.say({
        ...line,
        text: TOTAL,
        heldBack: () => {
          held += 1;
        },
      });
      f.sent();
      f.queue.platformError();
      f.waits = pending;
      f.scheduler.advanceBy(LONG_MS);
      expect(f.tokens()).toEqual([TOTAL]);
      expect(held).toBe(1);
      f.over();
      f.say({ text: 'Sending your request.' });
      expect(f.sent()).toEqual([TOTAL, 'Sending your request.', TOTAL]);
    },
  );

  it('[T12][F05] a correction that the caller asks to hear again is an answer, and is not held', () => {
    const f = fixture();
    let held = 0;
    f.say({
      ...IN_PAUSE.line,
      text: TOTAL,
      heldBack: () => {
        held += 1;
      },
    });
    f.sent();
    f.waits = pending;
    expect(f.queue.repeat()).not.toBeNull();
    expect(f.sent()).toEqual([TOTAL, TOTAL]);
    expect(held).toBe(0);
  });

  it('[T06][F05] the end of the call waits for none of them, and nothing is said after the words that end it', () => {
    const f = fixture();
    f.waits = pending;
    for (const { name, line } of BY_ITSELF) f.say({ ...line, text: name });
    f.say({ ...IN_PAUSE.line, text: 'another' });
    f.sent();
    f.say({ text: 'The checkout is complete.' });
    f.say({ text: 'Goodbye.' });
    f.queue.finish();
    f.scheduler.advanceBy(LONG_MS);
    expect(f.tokens(), 'those that are answers are said, as every answer is then').toEqual([
      IN_PAUSE.name,
      'another',
      'The checkout is complete.',
      'Goodbye.',
    ]);
    expect(f.queue.waiting()).toBe(0);
    expect(f.scheduler.pendingCount()).toBe(0);
    expect(f.capture.records().filter((record) => record.event === 'callEndSent')).toHaveLength(1);
  });

  it('[T05][F03] what goes before a line of the reading: an alert and a correction that are held, as any that wait', () => {
    for (const { name, line } of [ALERT, CORRECTION, IN_PAUSE, ...MARKED]) {
      const f = fixture();
      f.waits = pending;
      f.say({ ...line, text: TOTAL });
      f.sent();
      expect(f.queue.aheadOfReading(), name).toBe(true);
      f.over();
      f.sent();
      expect(f.queue.aheadOfReading(), name).toBe(false);
    }
  });
});

describe('[T06][F05] an answer and an outcome that the call says by itself', () => {
  it('[T06][F05] with nothing pending each goes in the place of its priority, and is told nothing', () => {
    const f = fixture();
    let held = 0;
    const heldBack = (): void => {
      held += 1;
    };
    f.say({ text: 'an answer' });
    f.say({ ...ITS_ANSWER.line, text: 'its answer', heldBack });
    f.say({ text: 'a later answer' });
    f.say({ ...ITS_OUTCOME.line, text: 'its outcome', heldBack });
    f.say({ priority: 'outcome', text: 'a later outcome' });
    expect(f.sent()).toEqual([
      'its outcome',
      'a later outcome',
      'an answer',
      'its answer',
      'a later answer',
    ]);
    expect(held).toBe(0);
  });

  it.each(MARKED)(
    '[T06][F05] $name, queued while a question waits that is over before anything is sent: it goes after what is said to that all the same',
    ({ line }) => {
      const f = fixture();
      f.waits = pending;
      f.say({ ...line, text: TOTAL });
      f.over();
      f.say({ text: 'Request cancelled. Nothing was sent.' });
      f.say({ priority: 'alert', text: 'Tea changed.' });
      expect(f.sent()).toEqual(['Request cancelled. Nothing was sent.', TOTAL, 'Tea changed.']);
    },
  );

  it('[T06][F05] held together with a correction, an alert and the reading: in the order in which they were queued, behind the answers and before the alert', () => {
    const f = fixture();
    f.waits = pending;
    f.say({ priority: 'reading', text: 'reading' });
    f.say({ priority: 'alert', text: 'alert' });
    f.say({ ...ITS_ANSWER.line, text: 'its answer' });
    f.say({ ...IN_PAUSE.line, text: 'correction as an answer' });
    f.say({ ...ITS_OUTCOME.line, text: 'its outcome' });
    f.sent();
    f.over();
    f.say({ text: 'an answer' });
    expect(f.sent()).toEqual([
      'an answer',
      'its answer',
      'correction as an answer',
      'its outcome',
      'alert',
      'reading',
    ]);
  });

  it('[T06][F05] the mark does nothing at any other priority, nor on a line of the gate', () => {
    const f = fixture();
    f.waits = pending;
    f.say({ priority: 'safety', byItself: true, text: 'safety' });
    f.say({ priority: 'answer', byItself: true, text: QUESTION }, { gate: true });
    expect(f.sent()).toEqual(['safety', QUESTION]);
    f.waits = unread;
    f.say({ priority: 'alert', byItself: true, text: 'Tea changed.' });
    expect(f.sent()).not.toContain('Tea changed.');
  });

  it('[T06][F05] as the call ends each that waits is worded, before the words that end it: whoever queued it gives it no words when it is not to be said', () => {
    const f = fixture();
    let over = false;
    f.waits = pending;
    f.say({ ...ITS_OUTCOME.line, render: () => (over ? '' : 'its outcome') });
    f.say({ ...ITS_ANSWER.line, text: 'its answer' });
    f.sent();
    f.say({ text: 'Goodbye.' });
    over = true;
    f.queue.finish();
    expect(f.sent()).toEqual(['its answer', 'Goodbye.']);
    expect(f.warned()).toEqual([]);
  });

  it('[T06][T12][F05] an outcome that was cut off and is due again waits too, and goes after the answer', () => {
    const f = fixture();
    f.say({ ...ITS_OUTCOME.line, text: TOTAL });
    f.sent();
    f.queue.callerInterrupted();
    f.waits = pending;
    f.scheduler.advanceBy(LONG_MS);
    expect(f.tokens()).toEqual([TOTAL]);
    f.over();
    f.say({ text: 'Request cancelled. Nothing was sent.' });
    expect(f.sent()).toEqual([TOTAL, 'Request cancelled. Nothing was sent.', TOTAL]);
  });

  it('[T12][F05] an answer of this kind that the caller asks to hear again is theirs, and is not held', () => {
    const f = fixture();
    f.say({ ...ITS_ANSWER.line, text: TOTAL });
    f.sent();
    f.waits = pending;
    expect(f.queue.repeat()).not.toBeNull();
    expect(f.sent()).toEqual([TOTAL, TOTAL]);
  });
});

describe('[T06][F05] a line that is a question of the call’s own by the words it is given', () => {
  it('[T06][F05] it is asked once for each wording, after the words and before they go; the last line then is a question or none, and no wording without words asks', () => {
    const f = fixture();
    const order: string[] = [];
    let words = 'Shall I read every item?';
    const line: Partial<Utterance> = {
      ...ITS_ANSWER.line,
      render: () => {
        order.push('worded');
        return words;
      },
      asksBack: () => {
        order.push(`asked with ${String(f.tokens().length)} sent`);
        return words.endsWith('?');
      },
    };
    f.say(line);
    f.sent();
    expect(f.queue.lastLine()?.asksBack).toBe(true);
    words = 'Press 7 to hear it again.';
    f.say(line);
    f.sent();
    expect(f.queue.lastLine()?.asksBack).toBe(false);
    words = '';
    f.say(line);
    f.sent();
    expect(order).toEqual(['worded', 'asked with 0 sent', 'worded', 'asked with 1 sent', 'worded']);
  });

  it('[T06][F05] one that throws, or gives anything but true, is none', () => {
    const answers = [
      () => {
        throw new Error('the mark failed');
      },
      () => 'yes' as unknown as boolean,
    ];
    for (const asksBack of answers) {
      const f = fixture();
      f.say({ text: TOTAL, asksBack });
      expect(f.sent()).toEqual([TOTAL]);
      expect(f.queue.lastLine()?.asksBack).toBe(false);
    }
  });

  it('[T06][F05] held while it could not ask, and worded when it can: it is a question then', () => {
    const f = fixture();
    f.waits = pending;
    let asks = false;
    f.say({ ...ITS_ANSWER.line, text: 'Shall I read every item?', asksBack: () => asks });
    f.sent();
    asks = true;
    f.over();
    f.sent();
    expect(f.queue.lastLine()?.asksBack).toBe(true);
  });

  it('[T06][T12][F05] the copy after a platform error stands where the question stood, and the line said again asks again; one that did not ask goes behind what waits', () => {
    for (const asks of [true, false]) {
      const f = fixture();
      f.say({ text: TOTAL, asksBack: () => asks });
      f.sent();
      f.say({ text: 'an answer' });
      f.queue.platformError();
      const after = asks ? [TOTAL, 'an answer'] : ['an answer', TOTAL];
      expect(f.sent().slice(1)).toEqual(after);
      f.say({ text: TOTAL, asksBack: () => asks });
      f.sent();
      f.queue.repeat();
      f.sent();
      expect(f.queue.lastLine()?.asksBack).toBe(asks);
    }
  });
});
