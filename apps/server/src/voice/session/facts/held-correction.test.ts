import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { BasketNotice, BasketView, LineFacts, Question } from '../../../services/facade.js';
import { estimatedSpeakingMs } from '../../dialog/welcome/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { SKU, UNAVAILABLE, line, sampleLines, view } from '../../templates/query/test-support.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { createScriptedPlaybackTracker } from '../playback/index.js';
import { createSpeechQueue, type CallSpeechQueue } from '../queue/speech-queue.js';
import type { FlowSayOptions, SpeechPriority, Utterance, UtteranceId } from '../types.js';
import { createSpokenFacts, statedFrom, type FactsSession, type SpokenFacts } from './index.js';

/*
 * The correction of a value that was just said, while a question waits for its yes: it is said once
 * that is over, from the bill as it is then, and only what is still to be put right by then
 * (docs/TEST_PLAN.md, T05, T06 and T13). The record of spoken facts by itself, with the speech queue
 * of a call and a fake clock. The test says whether a confirmation is pending, and the record is told
 * of each line as the conversation tells it.
 */

const COALESCE_MS = 750;
const QUIET_MS = 1_500;
/** When a correction is queued after a change, and the longest that more changes put it off. */
const SETTLED_MS = 900;
const LONGEST_MS = 1_500;
/** Longer than any line of these tests takes to say, and than any wait of the record. */
const LONG_MS = 30_000;

const TOTAL: Question = { field: 'total' };
const COFFEE_LINE = line(SKU.coffee).lineId;
const COFFEE_QUANTITY: Question = { field: 'quantity', lineId: COFFEE_LINE };
const COFFEE_PRICE: Question = { field: 'linePrice', lineId: COFFEE_LINE };

const NOTICE = 'The notice of the call.';
const QUESTION = 'Ask the cashier to change two packets of instant coffee to one?';
const SENDING = 'Sending your request.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';

const coffees = (quantity: number): LineFacts => line(SKU.coffee, { quantity, version: 2 });
const sampleWith = (...changed: readonly LineFacts[]): LineFacts[] =>
  sampleLines().map((each) => changed.find(({ item }) => item.sku === each.item.sku) ?? each);

interface Call {
  readonly record: SpokenFacts;
  readonly queue: CallSpeechQueue;
  readonly scheduler: FakeScheduler;
  /** What the gate says of a pending confirmation. */
  waits: () => boolean;
  /** The call says the answer to a question, from the bill as it is when it is sent. */
  tell(question: Question, priority?: SpeechPriority): void;
  /** The call says a line that states no fact of the bill. */
  say(words: string, priority?: SpeechPriority): void;
  /** The caller's words cut the speech, and the gate asks the question about them. */
  asks(): void;
  /** The gate reads the question again. The record is not told of a line of the gate. */
  rereads(): void;
  /** The confirmation is over, and this is what the call says to that. */
  over(words?: string): void;
  /** The register's bill becomes this one, one revision on. */
  change(...lines: readonly LineFacts[]): void;
  /** The view of the bill becomes this one. */
  becomes(next: BasketView): void;
  /** The bill with these lines, at the revision that follows. */
  next(...lines: readonly LineFacts[]): BasketView;
  pause(on: boolean): void;
  wait(ms: number): void;
  /** The words sent since the last look, oldest first. */
  fresh(): string[];
  /** What the record gave back for each line, called when that line was heard to its end. */
  readonly ends: (() => void)[];
  /** How many corrections the record has queued. */
  corrections(): number;
  warnings(): readonly unknown[];
}

function call(options: { readonly paused?: boolean } = {}): Call {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  const logger = createLogger({ destination: capture.destination });
  let bill: BasketView = view({ lines: sampleLines() });
  let revision = 1;
  let paused = options.paused === true;
  let sent: string[] = [];
  let corrections = 0;
  const ends: (() => void)[] = [];

  const queue = createSpeechQueue({
    port: {
      open: true,
      send: (message) => {
        if (message.type === 'text') sent.push(message.token);
        return true;
      },
      close: () => undefined,
    },
    outbound: relayMessages.outbound,
    clock: scheduler,
    scheduler,
    tracker: createScriptedPlaybackTracker(),
    logger,
    coalesceMs: COALESCE_MS,
    quietMs: QUIET_MS,
    confirmationWaits: () => self.waits(),
  });

  /** A line as the conversation's view of the session queues it: the record hears it as it is worded. */
  const queued = (utterance: Utterance, sayOptions?: FlowSayOptions): UtteranceId =>
    queue.say(
      {
        ...utterance,
        render: () => {
          const words = utterance.render();
          if (words === '') return words;
          const end = record.said({
            priority: utterance.priority,
            words,
            states: utterance.states?.() ?? [],
            at: scheduler.now(),
            view: () => bill,
          });
          if (typeof end === 'function') ends.push(end);
          return words;
        },
      },
      sayOptions?.replaces === undefined ? {} : { replaceKey: sayOptions.replaces },
    );

  const session: FactsSession = {
    speech: {
      say: (utterance, sayOptions) => {
        if (utterance.corrects === true) corrections += 1;
        return queued(utterance, sayOptions);
      },
      cancel: (id) => queue.cancel(id),
    },
    paused: () => paused,
    ended: false,
  };

  const record = createSpokenFacts({
    clock: scheduler,
    scheduler,
    logger,
    view: () => bill,
    words: {
      answer: (of, question) => queryAnswer(of, question),
      feedLoss: () => NOTICE,
    },
    lineChangeKey: (lineId, version) => `${lineId}:${String(version)}`,
    speakingMs: estimatedSpeakingMs,
  });

  const notify = (notice: BasketNotice): void => {
    record.noticed(notice, session);
  };

  const self: Call = {
    record,
    queue,
    scheduler,
    waits: () => false,
    tell: (question, priority = 'answer') => {
      let stated: readonly Question[] = [];
      queued({
        priority,
        render: () => {
          stated = statedFrom(bill, question);
          return queryAnswer(bill, question);
        },
        states: () => stated,
      });
      scheduler.advanceBy(0);
    },
    say: (words, priority = 'answer') => {
      queued({ priority, render: () => words });
      scheduler.advanceBy(0);
    },
    asks: () => {
      if (!paused) queue.callerSpoke(true);
      self.waits = () => true;
      self.rereads();
    },
    rereads: () => {
      queue.say({ priority: 'answer', render: () => QUESTION }, { gate: true });
      scheduler.advanceBy(0);
    },
    over: (words = SENDING) => {
      self.waits = () => false;
      queued({ priority: 'answer', render: () => words });
      queue.confirmationOver();
      scheduler.advanceBy(0);
    },
    next: (...lines) => {
      revision += 1;
      return view({ revision, lines });
    },
    change: (...lines) => {
      bill = self.next(...lines);
      notify({ kind: 'applied', event: {} as Extract<BasketNotice, { kind: 'applied' }>['event'] });
    },
    becomes: (next) => {
      bill = next;
      notify({ kind: 'availability', view: next });
    },
    pause: (on) => {
      paused = on;
      queue.setPaused(on);
    },
    wait: (ms) => {
      scheduler.advanceBy(ms);
    },
    fresh: () => {
      const words = sent;
      sent = [];
      return words;
    },
    ends,
    corrections: () => corrections,
    warnings: () =>
      capture
        .records()
        .filter(({ event }) => event === 'speechRenderEmpty' || event === 'spokenFactsFailed'),
  };
  queue.start();
  if (paused) queue.setPaused(true);
  self.becomes(bill);
  return self;
}

/** A call that was saying the total of ₹1,140 as the caller asked for a change, and then it is ₹900. */
function totalHeld(options: { readonly paused?: boolean } = {}): Call {
  const c = call(options);
  c.tell(TOTAL);
  c.wait(1_000);
  c.asks();
  c.wait(2_000);
  c.change(...sampleWith(coffees(1)));
  c.wait(SETTLED_MS + QUIET_MS);
  expect(c.fresh()).toEqual([TOTAL_1140, QUESTION]);
  expect(c.queue.waiting(), 'the correction waits').toBe(1);
  return c;
}

const WITH_SPEECH_ON_AND_PAUSED = [
  { name: 'while speech is on', paused: false },
  { name: 'while speech is paused', paused: true },
];

describe('[T05][T06][T13][F05] a value that changes while a question waits for its yes', () => {
  it.each(WITH_SPEECH_ON_AND_PAUSED)(
    '[T05][T06][T13][F05] $name: it is corrected once the question is answered, however long that takes, after what the answer brings, and once',
    ({ paused }) => {
      const c = totalHeld({ paused });
      c.wait(LONG_MS);
      c.rereads();
      c.wait(LONG_MS);
      expect(c.fresh(), 'nothing but the question').toEqual([QUESTION]);
      c.over();
      expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
      c.wait(LONG_MS);
      expect(c.fresh()).toEqual([]);
      expect(c.queue.waiting()).toBe(0);
      expect(c.scheduler.pendingCount()).toBe(0);
      expect(c.warnings()).toEqual([]);
    },
  );

  it('[T06][T13][F05] the answer in speech: it waits for the quiet after that as well', () => {
    const c = totalHeld();
    c.queue.callerSpoke(true);
    c.over();
    c.wait(QUIET_MS - 1);
    expect(c.fresh()).toEqual([SENDING]);
    c.wait(1);
    expect(c.fresh()).toEqual([TOTAL_900]);
  });

  it('[T13][F05] it gives the bill as it is when it is said, whatever changed since', () => {
    const c = totalHeld();
    c.change(...sampleWith(coffees(3)));
    c.wait(3_000);
    c.change(...sampleWith(coffees(4)));
    c.over();
    c.wait(SETTLED_MS);
    expect(c.fresh()).toEqual([SENDING, queryAnswer(c.next(...sampleWith(coffees(4))), TOTAL)]);
  });

  it('[T13][F05] a change right as the question is asked, and one before it: both wait', () => {
    for (const before of [0, SETTLED_MS - 1]) {
      const c = call();
      c.tell(TOTAL);
      c.change(...sampleWith(coffees(1)));
      c.wait(before);
      c.asks();
      c.wait(LONG_MS);
      expect(c.fresh(), String(before)).toEqual([TOTAL_1140, QUESTION]);
      c.over();
      expect(c.fresh(), String(before)).toEqual([SENDING, TOTAL_900]);
    }
  });

  it('[T13][F05] a change after the line had ended is a routine one still: nothing is said of it', () => {
    const c = call();
    c.tell(TOTAL);
    c.wait(LONG_MS);
    c.asks();
    c.change(...sampleWith(coffees(1)));
    c.wait(LONG_MS);
    c.over();
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual([TOTAL_1140, QUESTION, SENDING]);
  });

  it('[T13][F05] a line that was reported as heard to its end after the change leaves the correction owed', () => {
    const c = totalHeld();
    c.ends[0]?.();
    c.wait(LONG_MS);
    c.over();
    expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
  });

  it('[T05][T13][F05] a question that is replaced by another: the correction waits for the second as well', () => {
    const c = totalHeld();
    c.queue.confirmationOver();
    c.rereads();
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual([QUESTION]);
    c.over();
    expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
  });

  it('[T06][T13][F05] when the gate cannot say whether a question waits, the correction is said', () => {
    for (const { paused } of WITH_SPEECH_ON_AND_PAUSED) {
      const c = call({ paused });
      c.waits = () => {
        throw new Error('the gate failed');
      };
      c.tell(TOTAL);
      c.wait(1_000);
      c.change(...sampleWith(coffees(1)));
      c.wait(SETTLED_MS);
      expect(c.fresh()).toEqual([TOTAL_1140, TOTAL_900]);
    }
  });
});

describe('[T05][T13][F05] what was told while the correction waited is not said again', () => {
  it.each(
    WITH_SPEECH_ON_AND_PAUSED.flatMap(({ name, paused }) =>
      (['answer', 'outcome', 'safety'] as const).map((priority) => ({ name, paused, priority })),
    ),
  )(
    '[T05][T13][F05] $name: the total was told by a line at the $priority priority, so nothing is left to correct and the correction is taken back',
    ({ paused, priority }) => {
      const c = totalHeld({ paused });
      c.tell(TOTAL, priority);
      expect(c.fresh()).toEqual([TOTAL_900]);
      expect(c.queue.waiting()).toBe(0);
      c.rereads();
      c.over();
      c.wait(LONG_MS);
      expect(c.fresh()).toEqual([QUESTION, SENDING]);
      expect(c.warnings()).toEqual([]);
    },
  );

  it.each(WITH_SPEECH_ON_AND_PAUSED)(
    '[T05][T13][F05] $name: by what the call says to the answer itself',
    ({ paused }) => {
      const c = totalHeld({ paused });
      c.waits = () => false;
      c.queue.confirmationOver();
      c.tell(TOTAL);
      c.wait(LONG_MS);
      expect(c.fresh()).toEqual([TOTAL_900]);
    },
  );

  it('[T05][T13][F05] by the answer to another question that gives the same fact; what that one did not give is still corrected', () => {
    const c = call();
    c.tell(COFFEE_QUANTITY);
    c.tell(TOTAL);
    c.asks();
    c.change(...sampleWith(coffees(1)));
    c.wait(QUIET_MS);
    c.fresh();
    c.tell(COFFEE_PRICE);
    expect(c.fresh()).toEqual([queryAnswer(c.next(...sampleWith(coffees(1))), COFFEE_PRICE)]);
    c.wait(LONG_MS);
    c.over();
    expect(c.fresh(), 'the quantity was told with the price, and the total was not').toEqual([
      SENDING,
      TOTAL_900,
    ]);
  });

  it('[T05][T13][F05] a fact stays told when that line is long over and the bill changes again', () => {
    const c = call();
    const breads = line(SKU.bread, { quantity: 2, version: 2 });
    c.change(...sampleWith(breads));
    // "Two packets of instant coffee and two loaves of bread are on the register."
    c.tell({ field: 'repeats' });
    c.asks();
    c.change(...sampleWith(breads, coffees(1)));
    c.wait(QUIET_MS);
    expect(c.queue.waiting(), 'the coffee is to be corrected').toBe(1);
    c.tell(COFFEE_QUANTITY);
    c.wait(LONG_MS);
    c.change(...sampleWith(breads, coffees(3)));
    c.wait(LONG_MS);
    c.fresh();
    c.over();
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual([SENDING]);
    expect(c.warnings()).toEqual([]);
  });

  it('[T05][T13][F05] an alert about the same change that waited with it goes first, and tells it', () => {
    const c = call();
    c.tell(COFFEE_QUANTITY);
    c.asks();
    c.change(...sampleWith(coffees(1)));
    // As the alerts queue it, in the step of the change.
    c.queue.say({
      priority: 'alert',
      coalesceKey: 'coffee:2',
      render: () => {
        c.record.said({
          priority: 'alert',
          words: 'One packet of instant coffee is on the register.',
          states: [COFFEE_QUANTITY],
          at: c.scheduler.now(),
          view: () => view({ revision: 2, lines: sampleWith(coffees(1)) }),
        });
        return 'One packet of instant coffee is on the register.';
      },
    });
    c.wait(LONG_MS);
    c.fresh();
    c.over();
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual([SENDING, 'One packet of instant coffee is on the register.']);
    expect(c.warnings()).toEqual([]);
  });
});

describe('[T05][T13][F05] the bill is back to what was said', () => {
  it.each(WITH_SPEECH_ON_AND_PAUSED)(
    '[T05][T13][F05] $name: nothing is said of it once the question is answered, and nothing is logged',
    ({ paused }) => {
      const c = totalHeld({ paused });
      c.change(...sampleLines());
      c.wait(LONG_MS);
      c.over();
      c.wait(LONG_MS);
      expect(c.fresh()).toEqual([SENDING]);
      expect(c.queue.waiting()).toBe(0);
      expect(c.warnings()).toEqual([]);
      // That settled it: a change from here on is a routine one.
      c.change(...sampleWith(coffees(1)));
      c.wait(LONG_MS);
      expect(c.fresh()).toEqual([]);
    },
  );

  it.each(WITH_SPEECH_ON_AND_PAUSED)(
    '[T13][F05] $name: and then is not again, while the question still waits: what was said is false, and is corrected',
    ({ paused }) => {
      const c = totalHeld({ paused });
      c.change(...sampleLines());
      c.wait(LONG_MS);
      c.change(...sampleWith(coffees(1)));
      c.wait(LONG_MS);
      expect(c.fresh()).toEqual([]);
      c.over();
      expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
    },
  );

  it('[T13][F05] with one of two values back, the other is corrected alone', () => {
    const c = call();
    c.tell(COFFEE_QUANTITY);
    c.tell(TOTAL);
    c.asks();
    c.change(...sampleWith(coffees(1)));
    c.wait(QUIET_MS);
    c.fresh();
    c.change(...sampleWith(line(SKU.bread, { quantity: 2, version: 2 })));
    c.wait(QUIET_MS);
    c.over();
    expect(c.fresh()).toEqual([
      SENDING,
      queryAnswer(c.next(...sampleWith(line(SKU.bread, { quantity: 2, version: 2 }))), TOTAL),
    ]);
  });
});

describe('[T13][F05] the bill cannot be read while a correction waits', () => {
  it('[T13][F05] the notice is said at once, the correction is taken back, and it waits again once the facts return', () => {
    const c = totalHeld();
    c.becomes(UNAVAILABLE.stale);
    c.wait(0);
    expect(c.fresh()).toEqual([NOTICE]);
    expect(c.queue.waiting()).toBe(0);
    c.wait(LONG_MS);
    c.becomes(c.next(...sampleWith(coffees(1))));
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual([]);
    c.over();
    expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
  });

  it('[T13][F05] the facts return as they were said, and change again while the question still waits: it is corrected', () => {
    const c = totalHeld();
    c.becomes(UNAVAILABLE.stale);
    c.becomes(c.next(...sampleLines()));
    c.wait(LONG_MS);
    c.change(...sampleWith(coffees(1)));
    c.wait(LONG_MS);
    c.fresh();
    c.over();
    expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
  });

  it('[T13][F05] the link ends while it waits: nothing is left to say of that bill', () => {
    const c = totalHeld();
    c.becomes(UNAVAILABLE.notLinked);
    expect(c.queue.waiting()).toBe(0);
    c.over();
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual([SENDING]);
    expect(c.scheduler.pendingCount()).toBe(0);
  });
});

describe('[T05][T13][F05] the lines that the call says while a correction waits', () => {
  it('[T05][T13][F05] each has it queued anew, once, with nothing left running', () => {
    const c = totalHeld();
    const before = c.corrections();
    for (let lines = 1; lines <= 5; lines += 1) {
      c.say('That key does nothing here.');
      expect(c.corrections() - before).toBe(lines);
      expect(c.queue.waiting()).toBe(1);
      expect(c.scheduler.pendingCount()).toBe(0);
      c.rereads();
      expect(c.corrections() - before, 'a reading of the question is not told here').toBe(lines);
    }
    c.fresh();
    c.over();
    expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
  });

  it('[T05][T13][F05] while speech is paused it keeps its place, and everything goes past it', () => {
    const c = totalHeld({ paused: true });
    const before = c.corrections();
    c.say('That key does nothing here.');
    c.rereads();
    expect(c.fresh()).toEqual(['That key does nothing here.', QUESTION]);
    expect(c.corrections()).toBe(before);
    expect(c.queue.waiting()).toBe(1);
  });

  it('[T13][F05] speech is on again while it waits as an answer: from then on it waits for quiet, as an alert', () => {
    const c = totalHeld({ paused: true });
    c.pause(false);
    c.say('Speech is on again.');
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual(['Speech is on again.']);
    c.queue.callerSpoke(true);
    c.over();
    c.wait(QUIET_MS - 1);
    expect(c.fresh()).toEqual([SENDING]);
    c.wait(1);
    expect(c.fresh()).toEqual([TOTAL_900]);
  });
});

describe('[T05][T13][F05] a question that begins as the correction is being worded', () => {
  /** The gate has nothing pending as the queue asks first, and something as it asks again. */
  const heldWithItsWords = (options: { readonly paused?: boolean } = {}): Call => {
    const c = call(options);
    c.tell(TOTAL);
    c.wait(1_000);
    c.change(...sampleWith(coffees(1)));
    let asked = 0;
    c.waits = () => {
      asked += 1;
      return asked > 1;
    };
    c.wait(SETTLED_MS);
    expect(asked).toBe(2);
    expect(c.fresh(), 'it had its words, and nobody heard them').toEqual([TOTAL_1140]);
    expect(c.queue.waiting()).toBe(1);
    c.wait(LONG_MS);
    return c;
  };

  it.each(WITH_SPEECH_ON_AND_PAUSED)(
    '[T05][T13][F05] $name: it is said later, worded anew from the bill as it is then',
    ({ paused }) => {
      const c = heldWithItsWords({ paused });
      c.change(...sampleWith(coffees(3)));
      c.wait(LONG_MS);
      c.over();
      expect(c.fresh()).toEqual([SENDING, queryAnswer(c.next(...sampleWith(coffees(3))), TOTAL)]);
      expect(c.queue.waiting()).toBe(0);
    },
  );

  it.each(WITH_SPEECH_ON_AND_PAUSED)(
    '[T05][T13][F05] $name: it is left out when a line has told the value meanwhile, and when the bill is back',
    ({ paused }) => {
      const told = heldWithItsWords({ paused });
      told.tell(TOTAL);
      told.over();
      told.wait(LONG_MS);
      expect(told.fresh()).toEqual([TOTAL_900, SENDING]);

      const back = heldWithItsWords({ paused });
      back.change(...sampleLines());
      back.wait(LONG_MS);
      back.over();
      back.wait(LONG_MS);
      expect(back.fresh()).toEqual([SENDING]);
      expect(back.warnings()).toEqual([]);
    },
  );
});

describe('[T13][F05] after a correction that waited, the next one comes as ever', () => {
  it('[T13][F05] a change while it is being said is corrected when it has had the time to be heard, and one after that is a routine one', () => {
    const c = totalHeld();
    c.over();
    expect(c.fresh()).toEqual([SENDING, TOTAL_900]);
    const sending = estimatedSpeakingMs(SENDING);
    const correction = estimatedSpeakingMs(TOTAL_900);
    c.wait(1_000);
    c.change(...sampleWith(coffees(3)));
    c.wait(sending + correction - 1_000 - 1);
    expect(c.fresh(), 'nothing while the first is being said').toEqual([]);
    c.wait(1);
    expect(c.fresh()).toEqual([queryAnswer(c.next(...sampleWith(coffees(3))), TOTAL)]);
    c.wait(LONG_MS);
    c.change(...sampleWith(coffees(4)));
    c.wait(LONG_MS);
    expect(c.fresh()).toEqual([]);
  });

  it('[T13][F05] quick changes right after the question: one correction, no later than 1,500 ms after the first that called for one', () => {
    const c = call();
    c.tell(TOTAL);
    c.asks();
    c.over();
    c.wait(1_000);
    c.change(...sampleWith(coffees(1)));
    c.wait(700);
    c.change(...sampleWith(coffees(3)));
    c.wait(LONGEST_MS - 700 - 1);
    expect(c.fresh()).toEqual([TOTAL_1140, QUESTION, SENDING]);
    c.wait(1);
    expect(c.fresh()).toEqual([queryAnswer(c.next(...sampleWith(coffees(3))), TOTAL)]);
  });
});
