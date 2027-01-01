import { describe, expect, it } from 'vitest';

import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  keyPress,
  prompt,
} from '../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { SHALL_I_GO_ON } from '../controller/open-answers.js';
import { QUESTION_WAIT_MS, SPEAKING_AT_MOST_MS } from './index.js';
import {
  BREAD,
  COFFEE,
  READBACK,
  RICE,
  TEA,
  longCatalog,
  oneOfEach,
  readingHarness,
  readingUnderWay,
  type ReadingHarness,
} from './test-support.js';

/*
 * What the reading waits for (docs/FEATURES.md, F03 and F05; docs/TEST_PLAN.md, T05 and T06): the
 * caller, everything else that the call has to say, and above all a question that waits for its yes.
 * A scan that comes meanwhile is told once that is over. `holds.test.ts` has the rule itself; here it
 * is what begins and what ends each reason.
 */

const QUIET_MS = 1_500;
const TEA_SCANNED = 'Tea, two hundred fifty grams, one hundred sixty rupees.';
const RICE_SCANNED = 'Rice, five kilos, four hundred rupees.';
const RESTART = 'There is a connection problem.';

const takes = (text: string): number => estimatedSpeakingMs(text);

/** The first line said from now on, with the milliseconds until it was. */
function nextLine(h: ReadingHarness, withinMs = 120_000): readonly [number, string] | undefined {
  h.timed();
  for (let passed = 0; passed <= withinMs; passed += 10) {
    h.advance(passed === 0 ? 0 : 10);
    const [first] = h.timed();
    if (first !== undefined) return [passed, first[1]];
  }
  return undefined;
}

describe('[F03] the caller comes first', () => {
  it('[F03] a sound: the scan is told once the quiet window after it has passed', () => {
    const h = readingUnderWay();
    h.hear(CALLER_ON);
    h.advance(700);
    h.facades.register.scan(TEA);
    h.hear(CALLER_OFF);
    expect(nextLine(h)).toEqual([QUIET_MS, TEA_SCANNED]);
  });

  it('[F03][T05] a caller who speaks for longer than the quiet window is not spoken over', () => {
    const h = readingUnderWay();
    h.hear(CALLER_ON);
    h.facades.register.scan(TEA);
    h.advance(9_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF, prompt('how much is that'));
    expect(nextLine(h)).toEqual([QUIET_MS, TEA_SCANNED]);
  });

  it('[F03] when the platform never says that the caller is done, the item is read all the same', () => {
    const h = readingUnderWay();
    h.hear(CALLER_ON);
    h.advance(1_000);
    h.facades.register.scan(TEA);
    // Another sign of the caller, after which nothing more comes.
    h.hear(prompt('how much', false));
    expect(nextLine(h)).toEqual([SPEAKING_AT_MOST_MS, TEA_SCANNED]);
    h.facades.register.scan(RICE);
    expect(nextLine(h), 'and the next one is not held again').toEqual([
      takes(TEA_SCANNED),
      RICE_SCANNED,
    ]);
  });

  it('[F03] words: the answer to them, and the quiet window after its end', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.hear(prompt('how much is that'));
    h.say('answer', 'It is one hundred sixty rupees.');
    h.advance(60_000);
    const answer = 'It is one hundred sixty rupees.';
    expect(h.timed().slice(0, 2)).toEqual([
      [0, answer],
      [takes(answer) + QUIET_MS, TEA_SCANNED],
    ]);
  });

  it('[F03] a key: as words do', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.hear(keyPress('5'));
    expect(nextLine(h)).toEqual([QUIET_MS, TEA_SCANNED]);
  });

  it('[F03] words that are still being worked out, however long that takes', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.state.workingOut = true;
    h.hear(prompt('how much is that'));
    h.advance(20_000);
    expect(h.fresh()).toEqual([]);
    h.state.workingOut = false;
    h.say('answer', 'One hundred sixty rupees.');
    expect(h.heardOut().slice(0, 2)).toEqual(['One hundred sixty rupees.', TEA_SCANNED]);
  });

  it('[F03] the keypad menu, for as long as it is open', () => {
    const h = readingUnderWay();
    h.state.menuOpen = true;
    h.facades.register.scan(TEA);
    h.advance(300_000);
    expect(h.fresh()).toEqual([]);
    h.state.menuOpen = false;
    expect(nextLine(h, 300)?.[1]).toBe(TEA_SCANNED);
  });

  it('[F03] a line that waits in the queue as the caller begins to speak is taken back', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.scheduler.schedule(0, () => {
      expect(h.session.speech.waiting(), 'the line for the tea waits').toBe(1);
      h.hear(CALLER_ON);
      expect(h.session.speech.waiting()).toBe(0);
      h.hear(CALLER_OFF);
    });
    expect(nextLine(h)).toEqual([QUIET_MS, TEA_SCANNED]);
  });

  it('[F03] while speech is paused the reading goes on, whatever is said in the shop', () => {
    const h = readingUnderWay();
    h.session.setPaused(true);
    h.hear(CALLER_ON);
    h.facades.register.scan(TEA);
    h.hear(prompt('nice weather today'));
    expect(nextLine(h)).toEqual([0, TEA_SCANNED]);
    // A key counts in every mode.
    h.facades.register.scan(RICE);
    h.hear(keyPress('5'));
    expect(nextLine(h)).toEqual([takes(TEA_SCANNED) + QUIET_MS, RICE_SCANNED]);
  });
});

describe('[F03] everything else that the call has to say goes first', () => {
  it.each(['safety', 'outcome', 'answer', 'alert'] as const)(
    '[F03] a line of the priority %s that comes in the same moment as a scan',
    (priority) => {
      const h = readingUnderWay();
      h.facades.register.scan(TEA);
      h.say(priority, 'Something else.');
      h.advance(60_000);
      expect(h.timed().slice(0, 2)).toEqual([
        [0, 'Something else.'],
        [takes('Something else.'), TEA_SCANNED],
      ]);
    },
  );

  it('[F03] a line that comes while an item is read waits behind that one line alone', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    h.start();
    h.advance(100);
    h.say('outcome', 'The cashier approved it.');
    h.advance(0);
    const sent = h.fresh();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe('The cashier approved it.');
  });

  it('[F03] an outcome that waits for its coalescing window is not overtaken', () => {
    const h = readingUnderWay();
    h.session.speech.say({
      priority: 'outcome',
      coalesceKey: 'request',
      render: () => 'The cashier approved it.',
    });
    h.facades.register.scan(TEA);
    expect(h.heardOut().slice(0, 2)).toEqual(['The cashier approved it.', TEA_SCANNED]);
  });

  it('[F03] an outcome that the caller cut off is said again before the next item', () => {
    const h = readingUnderWay();
    h.say('outcome', 'The cashier approved it.');
    h.advance(200);
    h.facades.register.scan(TEA);
    h.hear(INTERRUPT);
    expect(h.heardOut().slice(0, 3)).toEqual([
      'The cashier approved it.',
      'The cashier approved it.',
      TEA_SCANNED,
    ]);
  });

  it('[F03] an alert that waits because speech is paused does not hold it', () => {
    const h = readingUnderWay();
    h.session.setPaused(true);
    h.say('alert', 'An alert.');
    h.facades.register.scan(TEA);
    expect(nextLine(h)).toEqual([0, TEA_SCANNED]);
  });
});

describe('[F03] a question to the caller', () => {
  it('[F03] is waited on for eight seconds after its end', () => {
    const h = readingUnderWay();
    const question = 'Which coffee do you mean?';
    h.say('answer', question);
    h.facades.register.scan(TEA);
    h.advance(60_000);
    expect(h.timed().slice(0, 2)).toEqual([
      [0, question],
      [takes(question) + QUESTION_WAIT_MS, TEA_SCANNED],
    ]);
  });

  it('[F03] ends as the caller says or presses something: then it is the quiet window', () => {
    for (const reaction of [prompt('the instant one'), keyPress('5')]) {
      const h = readingUnderWay();
      const question = 'Which coffee do you mean?';
      h.say('answer', question);
      h.advance(takes(question) + 1_000);
      h.facades.register.scan(TEA);
      h.hear(reaction);
      expect(nextLine(h)?.[0]).toBe(QUIET_MS);
    }
  });

  it('[F03] is no less waited on for a sound without words', () => {
    const h = readingUnderWay();
    const question = 'Which coffee do you mean?';
    h.say('answer', question);
    h.advance(takes(question) + 1_000);
    h.facades.register.scan(TEA);
    h.hear(CALLER_ON, CALLER_OFF);
    expect(nextLine(h)).toEqual([QUESTION_WAIT_MS - 1_000, TEA_SCANNED]);
  });

  it('[F03] that the caller speaks over is waited on from there', () => {
    const h = readingUnderWay();
    h.say('answer', 'Which coffee do you mean?');
    h.advance(1_000);
    h.facades.register.scan(TEA);
    h.hear(INTERRUPT);
    expect(nextLine(h)).toEqual([QUESTION_WAIT_MS, TEA_SCANNED]);
  });

  it('[F03] "Shall I go on?" answered with words: the reading waits for what the call says to them', () => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    h.advance(22_000);
    expect(h.fresh().at(-1)).toContain(SHALL_I_GO_ON);
    h.hear(prompt('what is the total'));
    h.say('answer', 'An answer.');
    expect(h.heardOut()).toEqual([
      'An answer.',
      'Salt, one packet, twenty rupees. Honey, one packet, thirty rupees.',
      expect.stringMatching(/^Your current total/u),
    ]);
  });
});

describe('[F05][T06] nothing between a question and its yes', () => {
  /** A scan and everything that could bring a line out, each while the question waits. */
  const whilePending: readonly (readonly [string, (h: ReadingHarness) => void])[] = [
    ['a scan', () => undefined],
    ['a report that the readback was cut off', (h) => h.hear(INTERRUPT)],
    ['words that are no answer', (h) => h.hear(prompt('how much is the rice'))],
    ['a platform error', (h) => h.hear(PLATFORM_ERROR)],
    ['a repeat of the last answer', (h) => h.session.speech.repeat()],
    ['a change of how much is read', (h) => h.reading.setLevel('items', h.session)],
    ['a sound', (h) => h.hear(CALLER_ON, CALLER_OFF)],
  ];

  it.each(whilePending)('[F05][T06] %s while it waits', (_, happens) => {
    const h = readingUnderWay();
    h.ask();
    h.advance(3_000);
    expect(h.fresh()).toEqual([READBACK]);
    h.facades.register.scan(TEA);
    happens(h);
    h.advance(20_000);
    expect(h.session.gate.pending(), 'the question still waits').not.toBeNull();
    expect(h.fresh()).not.toContain(TEA_SCANNED);
    h.session.gate.end('cancelled');
    expect(h.heardOut()).toContain(TEA_SCANNED);
  });

  it('[F05][T06] a scan in the very moment in which the question comes up', () => {
    for (const first of ['scan', 'question'] as const) {
      const h = readingUnderWay();
      if (first === 'scan') h.facades.register.scan(TEA);
      h.ask();
      if (first === 'question') h.facades.register.scan(TEA);
      h.advance(40_000);
      expect(h.fresh()[0]).toBe(READBACK);
      expect(h.lines().map(({ text }) => text)).not.toContain(TEA_SCANNED);
    }
  });

  it('[F05][T06] a question that comes up when the line for a scan already waits to be sent', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.scheduler.schedule(0, () => {
      expect(h.session.speech.waiting()).toBe(1);
      h.ask();
    });
    h.advance(40_000);
    expect(h.fresh()[0]).toBe(READBACK);
    expect(h.lines().map(({ text }) => text)).not.toContain(TEA_SCANNED);
  });

  it('[F05][T06] a line that was sent before the question stands before it, and nothing follows', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(100);
    h.ask();
    h.facades.register.scan(RICE);
    h.advance(40_000);
    expect(h.fresh().slice(0, 2)).toEqual([TEA_SCANNED, READBACK]);
    expect(h.lines().map(({ text }) => text)).not.toContain(RICE_SCANNED);
  });

  it('[F05][T06] once it is answered, what came meanwhile is told after what the call says to it', () => {
    const h = readingUnderWay();
    h.ask();
    h.advance(10_000);
    h.fresh();
    h.facades.register.scan(TEA);
    h.hear(prompt('no'));
    h.say('answer', 'Nothing was sent.');
    expect(h.heardOut().slice(0, 2)).toEqual(['Nothing was sent.', TEA_SCANNED]);
  });
});

describe('[F03] a bill that is lost and comes back', () => {
  it.each(['stale', 'gap'] as const)(
    '[F03] %s: nothing is read, and then what differs from what was told',
    (reason) => {
      const h = readingUnderWay({ lines: SAMPLE_LINES });
      h.facades.register.setAvailability(reason);
      h.say('safety', RESTART);
      h.facades.register.setQuantity(COFFEE, 1);
      h.facades.register.setQuantity(BREAD, 0);
      expect(h.heardOut()).toEqual([RESTART]);
      expect(h.reading.over(), 'nobody knows what is left').toBe(false);
      h.facades.register.setAvailability(null);
      expect(h.heardOut()).toEqual([
        'Instant coffee, one packet now, two hundred forty rupees, but bread was taken off your bill.',
        'Your current total is eight hundred rupees.',
      ]);
    },
  );

  it('[F03] nothing for a bill that comes back as it was', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setAvailability('stale');
    h.advance(5_000);
    h.facades.register.setAvailability(null);
    expect(h.heardOut()).toEqual([]);
  });

  it('[F03] a line that waited in the queue as the bill was lost is not said', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.scheduler.schedule(0, () => {
      h.facades.register.setAvailability('stale');
      expect(h.session.speech.waiting()).toBe(0);
    });
    expect(h.heardOut()).toEqual([]);
  });

  it('[F03] a gap that closes without a notice is seen all the same', () => {
    const h = readingUnderWay();
    const view = h.facades.query.view.bind(h.facades.query);
    let gap = true;
    Object.assign(h.facades.query, {
      view: () => (gap ? { available: false, reason: 'gap' } : view()),
    });
    h.facades.register.scan(TEA);
    h.advance(5_000);
    expect(h.fresh()).toEqual([]);
    gap = false;
    expect(nextLine(h, 300)?.[1]).toBe(TEA_SCANNED);
  });
});

describe('[F03] the end of the call', () => {
  it('[F03] stopped: nothing more is said, no timer is left, and nothing is left to say', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    h.start();
    h.advance(100);
    h.fresh();
    h.reading.stop();
    expect(h.scheduler.pendingCount()).toBe(0);
    h.facades.register.scan(TEA);
    h.hear(CALLER_ON);
    h.reading.changed();
    expect(h.scheduler.pendingCount(), 'but for the quiet window of the queue').toBeLessThan(2);
    expect(h.heardOut()).toEqual([]);
    expect(h.reading.over()).toBe(true);
  });

  it('[F03] stopped with a line in the queue: the line is taken back', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.scheduler.schedule(0, () => {
      expect(h.session.speech.waiting()).toBe(1);
      h.reading.stop();
      expect(h.session.speech.waiting()).toBe(0);
    });
    expect(h.heardOut()).toEqual([]);
  });

  it('[F03] a bill that is closed is not read any more', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(TEA, 0);
    h.facades.register.setState('CLOSED');
    expect(h.heardOut()).toEqual([]);
    expect(h.reading.over()).toBe(true);
  });

  it('[F03] with nothing left to say there is no timer', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    expect(h.scheduler.pendingCount()).toBe(0);
    h.hear(CALLER_ON, CALLER_OFF);
    h.advance(QUIET_MS);
    expect(h.scheduler.pendingCount()).toBe(0);
  });
});
