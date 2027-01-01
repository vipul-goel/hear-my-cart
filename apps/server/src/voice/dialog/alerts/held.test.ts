import { DraftIdSchema, VersionSchema, type Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { Question } from '../../../services/facade.js';
import type { FlowSession, SpeechPriority, Utterance } from '../../session/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { createAlertsDialog } from './index.js';
import { callHarness, type CallHarness, type CallHarnessOptions } from './test-support.js';

/*
 * An alert and a watch announcement while a question waits for its yes: they are said once that is
 * over, from the bill as it is then, and only what the caller does not know by then
 * (docs/TEST_PLAN.md, T05; docs/FEATURES.md, F03 and section 6.5). The fake facades, and a real call
 * session with its speech queue and its consent gate. Each line is told to the alerts as the
 * conversation tells it.
 *
 * The sample bill has two packets of instant coffee, and one each of rice, bread and tea.
 */

const COFFEE: Sku = 'COF-I';
const RICE: Sku = 'RIC';
const BREAD: Sku = 'BRD';

const QUESTION = 'Ask the cashier to change one box of tea to none? Say yes or no.';
const AGAIN = 'Ask the cashier to change one bag of rice to none? Say yes or no.';
const ANSWERED = 'All right. Nothing was sent.';
const THREE_COFFEES = 'Three packets of instant coffee are on the register.';
const FOUR_COFFEES = 'Four packets of instant coffee are on the register.';
const ONE_COFFEE = 'One packet of instant coffee is on the register.';
const DISCOUNT = 'Rice now has a discount of forty rupees.';
const COFFEE_GONE = 'Instant coffee is no longer on the bill.';
const COFFEE_AGAIN = 'Instant coffee was removed and added again.';
const STOPPED = 'I have stopped following it.';

const HELD_MS = 30_000;

interface Call {
  readonly h: CallHarness;
  readonly alerts: ReturnType<typeof createAlertsDialog>;
  /** The session as the conversation hands it on: each line is told to the alerts. */
  readonly session: FlowSession;
  /** Opens a question and lets it be said. */
  ask(words?: string): void;
  /** The question is over, and the call says this to it. */
  over(words?: string): void;
  /** The call says a line that states these facts of the bill. */
  tell(states: readonly Question[], priority?: SpeechPriority): void;
  /** What was said, other than these lines of the test. */
  fresh(): string[];
  /** The warnings about a line without words. */
  warned(): number;
}

const TOLD = 'The answer to a question.';

/** A linked call that follows its coffee, with both kinds of alert on. */
function call(options: CallHarnessOptions = {}): Call {
  const h = callHarness(options);
  const { speech } = h.session;
  const session: FlowSession = {
    handle: h.session.handle,
    turns: h.session.turns,
    input: h.session.input,
    playback: h.session.playback,
    gate: h.session.gate,
    get ended() {
      return h.session.ended;
    },
    paused: () => h.session.paused(),
    setPaused: (next) => {
      h.session.setPaused(next);
    },
    end: () => {
      h.session.end();
    },
    speech: {
      ...speech,
      say: (utterance: Utterance) =>
        speech.say({
          ...utterance,
          render: () => {
            const words = utterance.render();
            if (words !== '') c.alerts.said(() => utterance.states?.() ?? []);
            return words;
          },
        }),
    },
  };
  const begin = (words: string): void => {
    session.gate.begin({
      subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
      targetVersion: VersionSchema.parse(1),
      currentTargetVersion: () => VersionSchema.parse(1),
      readback: () => words,
      expiresAt: h.scheduler.now() + 45_000,
    });
  };
  const c: Call = {
    h,
    alerts: createAlertsDialog(h.deps),
    session,
    ask: (words = QUESTION) => {
      begin(words);
      h.advance(0);
      expect(h.fresh()).toEqual([words]);
    },
    over: (words = ANSWERED) => {
      session.gate.end('cancelled');
      session.speech.say({ priority: 'answer', render: () => words });
      h.advance(0);
    },
    tell: (states, priority = 'answer') => {
      session.speech.say({ priority, render: () => TOLD, states: () => states });
      h.advance(0);
    },
    fresh: () => h.fresh().filter((words) => words !== TOLD),
    warned: () => h.capture.records().filter(({ event }) => event === 'speechRenderEmpty').length,
  };
  c.alerts.start(session);
  c.alerts.set({ repeats: true, discounts: true }, session);
  c.alerts.watch(h.line(COFFEE).lineId, session);
  h.settle();
  h.fresh();
  return c;
}

const quantityOf = (c: Call, sku: Sku): Question => ({
  field: 'quantity',
  lineId: c.h.line(sku).lineId,
});

/** One change of each kind, what it gives, what tells the same, and what takes it back. */
const KINDS = [
  {
    name: 'a repeat alert',
    make: ({ h }: Call) => {
      h.facades.register.scan(BREAD);
    },
    says: 'Two loaves of bread are on the register.',
    tells: (c: Call) => quantityOf(c, BREAD),
    undo: ({ h }: Call) => {
      h.facades.register.setQuantity(BREAD, 1);
    },
  },
  {
    name: 'a discount alert',
    make: ({ h }: Call) => {
      h.facades.register.setDiscount(RICE, 4000);
    },
    says: DISCOUNT,
    tells: (c: Call): Question => ({ field: 'discount', lineId: c.h.line(RICE).lineId }),
    undo: ({ h }: Call) => {
      h.facades.register.setDiscount(RICE, 0);
    },
  },
  {
    name: 'an announcement of the watched line',
    make: ({ h }: Call) => {
      h.facades.register.setQuantity(COFFEE, 3);
    },
    says: THREE_COFFEES,
    tells: (c: Call) => quantityOf(c, COFFEE),
    undo: ({ h }: Call) => {
      h.facades.register.setQuantity(COFFEE, 2);
    },
  },
];

describe('[T05][T06][F03] an alert while a question waits for its yes', () => {
  it.each(KINDS)(
    '[T05][T06][F03] $name is said once the question is over, after what the call says to the answer, and once',
    ({ make, says }) => {
      const c = call();
      c.ask();
      make(c);
      c.h.advance(HELD_MS);
      expect(c.fresh()).toEqual([]);
      c.over();
      expect(c.fresh()).toEqual([ANSWERED, says]);
      c.h.settle();
      expect(c.fresh()).toEqual([]);
    },
  );

  it.each(KINDS)(
    '[T05][F03] $name whose change was taken back meanwhile is not said, and nothing is logged',
    ({ make, undo }) => {
      const c = call();
      c.ask();
      make(c);
      c.h.advance(HELD_MS / 2);
      undo(c);
      c.h.advance(HELD_MS / 2);
      c.over();
      c.h.settle();
      expect(c.fresh()).toEqual([ANSWERED]);
      expect(c.warned()).toBe(0);
    },
  );

  it.each(
    KINDS.flatMap((kind) =>
      (['answer', 'outcome', 'reading'] as const).map((priority) => ({ ...kind, priority })),
    ),
  )(
    '[T05][F03] $name that a line at the $priority priority has told meanwhile is not said, and nothing is logged',
    ({ make, tells, priority }) => {
      const c = call();
      c.ask();
      make(c);
      c.h.advance(HELD_MS);
      if (priority === 'reading') {
        // A line of the reading waits for the question as well, and goes after the alert: here it is
        // told as if another part of the call had said it.
        c.alerts.said(() => [tells(c)]);
      } else c.tell([tells(c)], priority);
      c.over();
      c.h.settle();
      expect(c.fresh()).toEqual([ANSWERED]);
      expect(c.warned()).toBe(0);
    },
  );

  it('[T05][F03] the line that the call says to the answer itself tells it: the alert is not said after it', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.advance(HELD_MS);
    c.session.gate.end('cancelled');
    c.tell([quantityOf(c, COFFEE)]);
    c.h.settle();
    expect(c.fresh()).toEqual([]);
  });

  it('[T05][F03] told and then changed again: the alert gives the quantity as it is', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.advance(HELD_MS / 2);
    c.tell([quantityOf(c, COFFEE)]);
    c.h.facades.register.setQuantity(COFFEE, 4);
    c.h.advance(HELD_MS / 2);
    c.over();
    expect(c.fresh()).toEqual([ANSWERED, FOUR_COFFEES]);
  });

  it('[T05][F03] told what it was first changed to, and then changed back: that is news to the caller', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 1);
    c.tell([quantityOf(c, COFFEE)]);
    c.h.facades.register.setQuantity(COFFEE, 2);
    c.h.advance(HELD_MS);
    c.over();
    expect(c.fresh()).toEqual([ANSWERED, 'Two packets of instant coffee are on the register.']);
  });

  it('[T05][F03] of a quantity and a discount, only the one that was not told is left', () => {
    for (const { field, left } of [
      { field: 'quantity', left: 'Instant coffee now has a discount of forty rupees.' },
      { field: 'discount', left: THREE_COFFEES },
    ] as const) {
      const c = call();
      const { lineId } = c.h.line(COFFEE);
      c.ask();
      c.h.facades.register.setQuantity(COFFEE, 3);
      c.h.facades.register.setDiscount(COFFEE, 4000);
      c.h.advance(HELD_MS);
      c.tell([{ field, lineId }]);
      c.over();
      expect(c.fresh(), field).toEqual([ANSWERED, left]);
    }
  });

  it('[T05][F03] a line that only rests on the quantity has not told it', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.advance(HELD_MS);
    c.tell([{ ...quantityOf(c, COFFEE), unnamed: true }]);
    c.tell([quantityOf(c, BREAD), { field: 'total' }]);
    c.over();
    expect(c.fresh()).toEqual([ANSWERED, THREE_COFFEES]);
  });

  it('[T05][F03] the question is replaced by another: the alert waits for that one as well', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.advance(HELD_MS);
    c.ask(AGAIN);
    c.h.advance(HELD_MS);
    expect(c.fresh()).toEqual([]);
    c.over();
    expect(c.fresh()).toEqual([ANSWERED, THREE_COFFEES]);
  });
});

describe('[T05][F03] several changes of one line while a question waits', () => {
  it('[T05][F03] they give one announcement, of where the line stands', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.advance(HELD_MS / 2);
    c.h.facades.register.setQuantity(COFFEE, 4);
    c.h.advance(HELD_MS / 2);
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED, FOUR_COFFEES]);
  });

  it('[T05][F03] the last one brings back what was there before the first: nothing is said, also when the question is over at once, and nothing is logged', () => {
    for (const ms of [HELD_MS, 300, 0]) {
      const c = call();
      c.ask();
      c.h.facades.register.setQuantity(COFFEE, 3);
      c.h.advance(5_000);
      c.h.facades.register.setQuantity(COFFEE, 2);
      c.h.advance(ms);
      c.over();
      c.h.settle();
      expect(c.fresh(), String(ms)).toEqual([ANSWERED]);
      expect(c.warned(), String(ms)).toBe(0);
    }
  });

  it('[T05][F03] the changes that came while the bill could not be checked: what the watch knew before them counts', () => {
    for (const { quantity, said } of [
      { quantity: 2, said: [] },
      { quantity: 4, said: [FOUR_COFFEES] },
    ] as const) {
      const c = call();
      c.ask();
      c.h.facades.register.setAvailability('gap');
      c.h.facades.register.setQuantity(COFFEE, 3);
      c.h.facades.register.setAvailability(null);
      c.h.advance(5_000);
      c.h.facades.register.setQuantity(COFFEE, quantity);
      c.h.advance(5_000);
      c.over();
      c.h.settle();
      expect(c.fresh()).toEqual([ANSWERED, ...said]);
    }
  });

  it('[F03] the caller turns the alerts off, or stops the watch, before the question is over: nothing is left to say', () => {
    const c = call();
    c.ask();
    c.h.facades.register.scan(BREAD);
    c.h.facades.register.setDiscount(RICE, 4000);
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.advance(5_000);
    c.alerts.set({ repeats: false, discounts: false }, c.session);
    c.alerts.stopWatch(c.session);
    c.h.settle();
    c.h.fresh();
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED]);
  });

  it('[F03] one kind is turned off: what the other has to tell waits on, and still leaves out what was told', () => {
    const c = call();
    const { lineId } = c.h.line(COFFEE);
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.facades.register.setDiscount(COFFEE, 4000);
    c.h.advance(5_000);
    c.tell([quantityOf(c, COFFEE)]);
    c.alerts.set({ repeats: false }, c.session);
    c.alerts.stopWatch(c.session);
    c.h.settle();
    c.h.fresh();
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED, 'Instant coffee now has a discount of forty rupees.']);
    expect(c.h.line(COFFEE).lineId).toBe(lineId);
  });
});

describe('[T05][F03] the watched line is removed while a question waits', () => {
  /** A call with a question open, whose watched line was then taken off the bill. */
  const removed = (): Call => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 0);
    c.h.advance(5_000);
    expect(c.fresh()).toEqual([]);
    return c;
  };

  it('[T05][F03] it is said once the question is over, and that following stopped', () => {
    const c = removed();
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED, `${COFFEE_GONE} ${STOPPED}`]);
  });

  it('[T05][F03] an answer has told meanwhile that it is off the bill: only that following stopped is left', () => {
    const c = call();
    const question = quantityOf(c, COFFEE);
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 0);
    c.h.advance(5_000);
    c.tell([question]);
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED, 'I have stopped following instant coffee.']);
    expect(c.warned()).toBe(0);
  });

  it('[T05][F03] scanned again as many times: that it was removed and added again, and that following stopped; with another quantity, that too', () => {
    for (const { scans, count } of [
      { scans: 2, count: [] },
      { scans: 1, count: [ONE_COFFEE] },
    ]) {
      const c = removed();
      // The scans of the new line are not watched, and no repeat is to be told of it here.
      c.alerts.set({ repeats: false }, c.session);
      c.h.settle();
      c.h.fresh();
      for (let n = 0; n < scans; n += 1) c.h.facades.register.scan(COFFEE);
      c.h.advance(5_000);
      c.over();
      c.h.settle();
      expect(c.fresh()).toEqual([ANSWERED, [COFFEE_AGAIN, ...count, STOPPED].join(' ')]);
    }
  });

  it('[T05][F03] scanned again twice, with repeat alerts on: the new line is told once, with the old one', () => {
    const c = removed();
    for (let n = 0; n < 3; n += 1) c.h.facades.register.scan(COFFEE);
    c.h.advance(5_000);
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED, `${COFFEE_AGAIN} ${THREE_COFFEES} ${STOPPED}`]);
    expect(c.warned()).toBe(0);
  });

  it('[T05][F03] scanned again as many times and followed again: nothing is left to say', () => {
    const c = removed();
    c.alerts.set({ repeats: false }, c.session);
    for (let n = 0; n < 2; n += 1) c.h.facades.register.scan(COFFEE);
    c.alerts.watch(c.h.line(COFFEE).lineId, c.session);
    c.h.settle();
    c.h.fresh();
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED]);
    expect(c.warned()).toBe(0);
  });

  it('[T05][F03] an item that is not watched is taken off after a repeat alert was held: it is told as off the bill, unless that was told', () => {
    for (const told of [false, true]) {
      const c = call();
      const question = quantityOf(c, BREAD);
      c.ask();
      c.h.facades.register.scan(BREAD);
      c.h.advance(5_000);
      c.h.facades.register.setQuantity(BREAD, 0);
      c.h.advance(5_000);
      if (told) c.tell([question]);
      c.over();
      c.h.settle();
      expect(c.fresh()).toEqual([ANSWERED, ...(told ? [] : ['Bread is no longer on the bill.'])]);
      expect(c.warned()).toBe(0);
    }
  });
});

describe('[T05][F03] what does not change for an announcement', () => {
  it('[T05][F03] one that no question held back tells the line as it stands, also when that was told while it waited, or is what it was before', () => {
    const told = call();
    told.h.facades.register.setQuantity(COFFEE, 3);
    told.tell([quantityOf(told, COFFEE)]);
    told.h.settle();
    expect(told.fresh()).toEqual([THREE_COFFEES]);

    const back = call();
    back.h.facades.register.setQuantity(COFFEE, 3);
    back.h.advance(100);
    back.h.facades.register.setQuantity(COFFEE, 2);
    back.h.settle();
    expect(back.fresh()).toEqual(['Two packets of instant coffee are on the register.']);
  });

  it('[T05][F03] nor does a question that was over before the announcement could have been said', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.tell([quantityOf(c, COFFEE)]);
    c.h.advance(300);
    c.over();
    c.h.settle();
    expect(c.fresh()).toEqual([ANSWERED, THREE_COFFEES]);
  });

  it('[T05][F03] what was said of the line in an announcement before counts for no later one: each tells its own change', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.advance(5_000);
    c.over();
    expect(c.fresh()).toEqual([ANSWERED, THREE_COFFEES]);
    c.ask(AGAIN);
    c.h.facades.register.setQuantity(COFFEE, 2);
    c.h.advance(5_000);
    c.over();
    expect(c.fresh()).toEqual([ANSWERED, 'Two packets of instant coffee are on the register.']);
  });
});

describe('[T05][F03] an announcement that has its words', () => {
  /** The utterance that the alerts queued last, as it is queued. */
  const queuedLast = ({ h }: Call): Utterance => {
    const last = h.queued.findLast(({ priority }) => priority === 'alert');
    if (last === undefined) throw new Error('expected an announcement');
    return last;
  };

  it('[T05][F03] and is held back with them: nobody heard them, so its own words have told nothing and what other lines tell then counts', () => {
    const c = call();
    c.h.facades.register.setQuantity(COFFEE, 3);
    const line = queuedLast(c);
    expect(line.render()).toBe(THREE_COFFEES);
    c.alerts.said(() => line.states?.() ?? []);
    line.heldBack?.();
    expect(line.render()).toBe(THREE_COFFEES);
    line.heldBack?.();
    c.alerts.said(() => [quantityOf(c, COFFEE)]);
    expect(line.render()).toBe('');
    expect(line.states?.()).toEqual([]);
  });

  it('[T05][T12][F03] and is said again after a platform error: what it left out stays left out, and the rest is said again', () => {
    const c = call();
    c.ask();
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.h.facades.register.setDiscount(COFFEE, 4000);
    c.h.advance(5_000);
    c.tell([quantityOf(c, COFFEE)]);
    c.over();
    const left = 'Instant coffee now has a discount of forty rupees.';
    expect(c.fresh()).toEqual([ANSWERED, left]);
    const error = relayMessages.parseInbound(JSON.stringify({ type: 'error' }));
    if (error.type === 'setup') throw new Error('not a call message');
    c.h.callSession.onMessage(error);
    c.h.settle();
    expect(c.fresh()).toEqual([left]);
  });

  it('[F03] what a line states is asked only while an announcement waits for its words', () => {
    const c = call();
    let asked = 0;
    const states = (): readonly Question[] => {
      asked += 1;
      return [{ field: 'total' }];
    };
    c.alerts.said(states);
    expect(asked).toBe(0);
    c.h.facades.register.setQuantity(COFFEE, 3);
    c.alerts.said(states);
    expect(asked).toBe(1);
    c.h.settle();
    c.alerts.said(states);
    expect(asked).toBe(1);
  });
});
