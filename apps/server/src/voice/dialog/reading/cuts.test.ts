import { describe, expect, it } from 'vitest';

import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  prompt,
} from '../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import { SHALL_I_GO_ON } from '../controller/open-answers.js';
import {
  CUTS_IN_A_ROW,
  ON_ITS_WAY_MS,
  OVER_AFTER_KEY_MS,
  QUESTION_WAIT_MS,
  QUIET_AFTER_CUTS_MS,
} from './index.js';
import {
  COFFEE,
  RICE,
  TEA,
  longCatalog,
  oneOfEach,
  readingHarness,
  readingUnderWay,
  type ReadingHarness,
} from './test-support.js';

/*
 * Lines that are cut off or refused (docs/FEATURES.md, F03; docs/TEST_PLAN.md, T05): speech or a key
 * stops the reading, and what was missed is said after it. Nothing is lost, whatever cut the line
 * off, and noise never makes the call repeat itself in a quick loop.
 */

const QUIET_MS = 1_500;
const TEA_SCANNED = 'Tea, two hundred fifty grams, one hundred sixty rupees.';
const TEA_TOTAL = 'Your current total is one hundred sixty rupees.';
const OPENING_ONE =
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.';

/** A short sound of the shop, that the platform takes for the caller and cuts the call off for. */
const noise = (h: ReadingHarness): void => {
  h.hear(CALLER_ON, INTERRUPT, CALLER_OFF);
};

/** Moves the time on until a line is sent, and gives how long that took. */
function untilSent(h: ReadingHarness, withinMs = 60_000): number {
  const before = h.lines().length;
  for (let passed = 0; passed <= withinMs; passed += 10) {
    h.advance(passed === 0 ? 0 : 10);
    if (h.lines().length > before) return passed;
  }
  throw new Error('nothing was sent');
}

describe('[F03] a line that was cut off is said again', () => {
  it('[F03] by a sound without words: after the quiet window', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(1_000);
    noise(h);
    expect(untilSent(h)).toBe(QUIET_MS);
    expect(h.heardOut()).toEqual([TEA_SCANNED, TEA_SCANNED, TEA_TOTAL]);
  });

  it('[F03] by words: after the answer to them', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(1_000);
    h.hear(INTERRUPT, prompt('what was that'));
    h.say('answer', 'An answer.');
    expect(h.heardOut()).toEqual([TEA_SCANNED, 'An answer.', TEA_SCANNED, TEA_TOTAL]);
  });

  it('[F03] by a key: after the quiet window', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(1_000);
    h.hear(keyPress('5'));
    h.advance(50);
    h.hear({
      type: 'info',
      name: 'dtmfDetected',
      value: '5',
    });
    h.hear(INTERRUPT);
    expect(h.heardOut()).toEqual([TEA_SCANNED, TEA_SCANNED, TEA_TOTAL]);
  });

  it('[F03] by a key that also cut off the answer to an earlier one: both are told again', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    const coffee = h.facades.register.setQuantity(COFFEE, 3);
    h.hear(keyPress('3'));
    h.say('answer', 'Three packets.', [{ field: 'linePrice', lineId: coffee.lineId }]);
    h.advance(1_500);
    h.hear(SPEECH_ON, keyPress('5'), SPEECH_OFF, INTERRUPT);
    expect(h.heardOut()).toEqual([
      'Three packets.',
      'Instant coffee again. Three packets now, seven hundred twenty rupees.',
      'Your current total is one thousand three hundred eighty rupees.',
    ]);
  });

  it('[F03] as the playback tracker reports it', () => {
    const h = readingUnderWay({ tracker: 'scripted' });
    h.facades.register.scan(TEA);
    h.advance(1_000);
    h.played.interrupt();
    expect(untilSent(h)).toBe(QUIET_MS);
    expect(h.heardOut()).toEqual([TEA_SCANNED, TEA_SCANNED, TEA_TOTAL]);
  });

  it('[F03] refused by the platform: worded anew, and not sent again as it was', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(100);
    h.hear(PLATFORM_ERROR);
    h.facades.register.scan(TEA);
    expect(untilSent(h)).toBe(QUIET_MS);
    expect(h.heardOut()).toEqual([
      TEA_SCANNED,
      'Tea, two boxes of two hundred fifty grams, three hundred twenty rupees.',
      'Your current total is three hundred twenty rupees.',
    ]);
  });

  it('[F03] the total, and the offer in it', () => {
    const h = readingUnderWay({ lines: [{ sku: TEA, quantity: 1 }] });
    h.facades.register.scan(RICE);
    h.advance(6_500);
    const total = h.fresh().at(-1);
    expect(total).toContain('Rice has an offer');
    noise(h);
    expect(h.heardOut()).toEqual([total]);
    expect(h.heardOut()).toEqual([]);
  });

  it('[F03] "Nothing is scanned yet.", and what was scanned meanwhile in its place', () => {
    const h = readingHarness();
    h.start();
    h.advance(1_000);
    noise(h);
    expect(h.heardOut()).toEqual([
      expect.stringMatching(/^Nothing is scanned/u),
      expect.stringMatching(/^Nothing is scanned/u),
    ]);
    const other = readingHarness();
    other.start();
    other.advance(1_000);
    noise(other);
    other.facades.register.scan(TEA);
    expect(other.heardOut().slice(1)).toEqual([TEA_SCANNED, TEA_TOTAL]);
  });

  it('[F03] a line that was over by then is not said again', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(20_000);
    noise(h);
    expect(h.heardOut()).toEqual([TEA_SCANNED, TEA_TOTAL]);
  });

  it('[F03] an answer that was cut off told nothing: the reading tells it', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    const coffee = h.facades.register.setQuantity(COFFEE, 3);
    h.say('answer', 'Three packets.', [{ field: 'linePrice', lineId: coffee.lineId }]);
    h.advance(500);
    noise(h);
    expect(h.heardOut()).toEqual([
      'Three packets.',
      'Instant coffee again. Three packets now, seven hundred twenty rupees.',
      'Your current total is one thousand three hundred eighty rupees.',
    ]);
  });
});

describe('[T05] what a line that was cut off held is told whatever the bill shows by then', () => {
  // The shopper may have heard all of it: nobody can tell how much was played before the cut.
  it('[T05] an item was taken off, and is scanned again: that it is on the bill', () => {
    const h = readingUnderWay({ lines: [{ sku: TEA, quantity: 1 }] });
    h.facades.register.setQuantity(TEA, 0);
    h.advance(1_000);
    expect(h.fresh()).toEqual(['Tea was taken off your bill.']);
    noise(h);
    h.facades.register.scan(TEA);
    expect(h.heardOut()).toEqual(['Tea, one box, one hundred sixty rupees.']);
    expect(h.heardOut()).toEqual([]);
  });

  it('[T05] an item was scanned, and is taken off again: that it is off the bill', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(1_000);
    expect(h.fresh()).toEqual([TEA_SCANNED]);
    noise(h);
    h.facades.register.setQuantity(TEA, 0);
    expect(h.heardOut()[0]).toBe('Tea was taken off your bill.');
    expect(h.heardOut()).toEqual([]);
  });

  it('[T05] a quantity was changed, and is changed back: what it is now', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(COFFEE, 1);
    h.advance(1_000);
    expect(h.fresh()).toEqual([
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
    ]);
    noise(h);
    h.facades.register.setQuantity(COFFEE, 2);
    expect(h.heardOut()).toEqual(['Instant coffee, two packets, four hundred eighty rupees.']);
  });

  it('[T05] the total, and the bill is back to the one told before: that total again', () => {
    const h = readingUnderWay({ lines: [{ sku: TEA, quantity: 1 }] });
    h.facades.register.scan(TEA);
    h.advance(
      estimatedSpeakingMs('Tea again. Two boxes now, three hundred twenty rupees.') + 2_500,
    );
    expect(h.fresh()).toEqual([
      'Tea again. Two boxes now, three hundred twenty rupees.',
      'Your current total is three hundred twenty rupees.',
    ]);
    noise(h);
    h.facades.register.setQuantity(TEA, 1);
    expect(h.heardOut()).toEqual([
      'Tea. One box left on your bill, one hundred sixty rupees.',
      TEA_TOTAL,
    ]);
  });

  it('[T05] two lines cut off at once: what each of them held', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    h.facades.register.setQuantity(TEA, 0);
    h.advance(1_000);
    h.say('answer', 'One packet.', [
      { field: 'quantity', lineId: h.facades.register.setQuantity(COFFEE, 1).lineId },
    ]);
    h.advance(1_000);
    expect(h.fresh()).toEqual(['Tea was taken off your bill.', 'One packet.']);
    noise(h);
    h.facades.register.scan(TEA);
    h.facades.register.setQuantity(COFFEE, 2);
    expect(h.heardOut()).toEqual([
      'Instant coffee, two packets, four hundred eighty rupees, and tea, one hundred sixty rupees.',
    ]);
  });
});

describe('[F03] a line that the platform refused, behind one that is being said', () => {
  it('[F03] the first goes on, and is over in its time: noise after that brings nothing again', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(100);
    expect(h.fresh()).toEqual([TEA_SCANNED]);
    h.advance(2_000);
    h.say('answer', 'An answer.');
    h.advance(0);
    h.hear(PLATFORM_ERROR);
    h.advance(estimatedSpeakingMs(TEA_SCANNED) - 2_050);
    noise(h);
    expect(h.heardOut().filter((text) => text === TEA_SCANNED)).toEqual([]);
  });

  it('[F03] noise while the first is still being said has it said again', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(100);
    expect(h.fresh()).toEqual([TEA_SCANNED]);
    h.advance(2_000);
    h.say('answer', 'An answer.');
    h.advance(0);
    h.hear(PLATFORM_ERROR);
    h.advance(500);
    noise(h);
    expect(h.heardOut().filter((text) => text === TEA_SCANNED)).toHaveLength(1);
  });
});

describe('[F03] a key while a line may still be playing, by the estimate of its length', () => {
  /** From the key until the next line, which is the total: the pause counts from the line's end. */
  const untilTotal = (keyAfterMs: number): number => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    h.advance(keyAfterMs);
    expect(h.fresh()).toEqual([TEA_SCANNED]);
    h.hear(keyPress('5'));
    const waited = untilSent(h);
    expect(h.fresh(), 'what was heard is not said again').toEqual([TEA_TOTAL]);
    return waited;
  };

  it('[F03] no report that the key cut it off: it was over, and nothing waits for the estimate', () => {
    expect(estimatedSpeakingMs(TEA_SCANNED)).toBeGreaterThan(3_000 + OVER_AFTER_KEY_MS);
    expect(untilTotal(3_000)).toBe(OVER_AFTER_KEY_MS + 2_000);
  });

  it('[F03] a line that was only just sent may not have begun: it is waited for', () => {
    expect(untilTotal(ON_ITS_WAY_MS - 10)).toBe(
      estimatedSpeakingMs(TEA_SCANNED) - (ON_ITS_WAY_MS - 10) + 2_000,
    );
  });

  it('[F03] a line sent just before the key is waited for behind one that was over', () => {
    const h = readingUnderWay();
    h.say('answer', 'One two three four five six seven eight nine ten.');
    h.advance(3_000);
    h.say('answer', 'One two three.');
    h.advance(10);
    h.hear(keyPress('5'));
    h.facades.register.scan(TEA);
    h.fresh();
    // The first is over at the latest half a second after the key, and the second follows it.
    const both = OVER_AFTER_KEY_MS + estimatedSpeakingMs('One two three.');
    expect(untilSent(h)).toBe(both + QUIET_MS);
  });

  it('[F03] the key that brought the call its bill ends the welcome in the same way', () => {
    const h = readingHarness({ lines: [{ sku: TEA, quantity: 1 }] });
    h.say('answer', 'One two three four five six seven eight nine ten.');
    h.advance(3_000);
    h.hear(keyPress('2'));
    h.start();
    h.fresh();
    expect(untilSent(h)).toBe(OVER_AFTER_KEY_MS);
  });
});

describe('[F03] a question of the opening that is cut off', () => {
  const asking = (): ReadingHarness => {
    const h = readingHarness({ lines: oneOfEach(8), catalog: longCatalog() });
    h.start();
    h.advance(12_000);
    expect(h.fresh().at(-1)).toContain(SHALL_I_GO_ON);
    return h;
  };

  it('[F03] by a sound: the wait for the answer, then the same items with the question', () => {
    const h = asking();
    expect(h.places).toEqual([6]);
    noise(h);
    // The three items of the line are left again, and a yes goes on with the first of them.
    expect(h.places).toEqual([6, 3]);
    expect(untilSent(h)).toBe(QUESTION_WAIT_MS);
    expect(h.fresh()).toEqual([expect.stringContaining(SHALL_I_GO_ON)]);
    expect(h.places.at(-1)).toBe(6);
  });

  it('[F03] by words: what they brought about, and no second question', () => {
    const h = asking();
    h.hear(INTERRUPT, prompt('is there any milk'));
    h.say('answer', 'An answer.');
    const sent = h.heardOut();
    expect(sent[0]).toBe('An answer.');
    expect(sent.slice(1).join(' ')).not.toContain(SHALL_I_GO_ON);
    // The items of the line that was cut off, and those after them.
    expect(sent.slice(1).join(' ')).toMatch(/Tea.*Filter coffee.*Sugar.*Salt.*Honey.*total/u);
  });
});

describe('[F03] noise', () => {
  /** Cuts off every line of the reading half a second after it is sent, and gives when each was. */
  function cutEveryLine(h: ReadingHarness, times: number): number[] {
    const waits: number[] = [];
    for (let time = 0; time < times; time += 1) {
      waits.push(untilSent(h));
      h.advance(500);
      noise(h);
    }
    return waits;
  }

  it('[F03] after three lines in a row that were cut off: one sentence for what is left, and a longer wait for each try', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    h.start();
    const waits = cutEveryLine(h, CUTS_IN_A_ROW + 4);
    expect(waits).toEqual([
      0,
      ...Array.from({ length: CUTS_IN_A_ROW - 1 }, () => QUIET_MS),
      ...Array.from({ length: 4 }, () => QUIET_AFTER_CUTS_MS),
    ]);
    const sent = h.fresh();
    expect(sent.slice(0, CUTS_IN_A_ROW)).toEqual([OPENING_ONE, OPENING_ONE, OPENING_ONE]);
    const allInOne =
      'Instant coffee, two packets, four hundred eighty rupees, and rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees.';
    expect(new Set(sent.slice(CUTS_IN_A_ROW))).toEqual(new Set([allInOne]));
    // Then it is quiet: nothing was lost.
    expect(h.heardOut()).toEqual([allInOne, expect.stringMatching(/^Your current total/u)]);
  });

  it('[F03] a line that is heard, a word or a key ends the longer wait', () => {
    for (const quiet of [
      (h: ReadingHarness) => h.advance(60_000),
      (h: ReadingHarness) => h.hear(prompt('hello')),
      (h: ReadingHarness) => h.hear(keyPress('5')),
    ]) {
      const h = readingUnderWay();
      h.facades.register.scan(TEA);
      cutEveryLine(h, CUTS_IN_A_ROW);
      quiet(h);
      h.advance(60_000);
      h.fresh();
      h.facades.register.scan(TEA);
      expect(untilSent(h)).toBe(0);
      noise(h);
      expect(untilSent(h)).toBe(QUIET_MS);
    }
  });

  it('[F03] three lines cut off by keys are no noise', () => {
    const h = readingUnderWay({ tracker: 'scripted' });
    h.facades.register.scan(TEA);
    untilSent(h);
    for (let time = 0; time < CUTS_IN_A_ROW + 1; time += 1) {
      h.advance(300);
      h.hear(keyPress('5'));
      h.played.interrupt();
      expect(untilSent(h)).toBe(QUIET_MS);
    }
  });

  it('[F03] a platform that refuses every line gets no quick loop either', () => {
    const h = readingUnderWay();
    h.facades.register.scan(TEA);
    let sent = 0;
    for (let time = 0; time < 120; time += 1) {
      h.advance(500);
      const now = h.lines().length;
      if (now > sent) h.hear(PLATFORM_ERROR);
      sent = h.lines().length;
    }
    // One minute: three tries at once, then one every five seconds or so.
    const tries = h.lines().filter(({ priority }) => priority === 'reading').length;
    expect(tries).toBeGreaterThan(8);
    expect(tries).toBeLessThan(16);
  });

  it('[F03] nor does a socket that fails for every line: it is said once the socket takes it', () => {
    const h = readingUnderWay();
    h.state.sendFails = true;
    h.facades.register.scan(TEA);
    h.advance(60_000);
    const lost = h.capture.records().filter(({ event }) => event === 'speechSendFailed').length;
    expect(lost).toBeGreaterThan(8);
    expect(lost).toBeLessThan(16);
    expect(h.reading.over(), 'the item is still to be told').toBe(false);
    h.state.sendFails = false;
    expect(h.heardOut()).toEqual([TEA_SCANNED, TEA_TOTAL]);
  });

  it('[F03] nor does something that holds the reading and can be seen only as a line is sent', () => {
    const h = readingUnderWay();
    let asked = 0;
    let seen = true;
    // The reading asks as it looks, and once more as its line is worded.
    Object.defineProperty(h.state, 'workingOut', {
      get: () => {
        asked += 1;
        return seen && asked % 2 === 0;
      },
    });
    h.facades.register.scan(TEA);
    h.advance(10_000);
    expect(h.fresh()).toEqual([]);
    expect(asked, 'it goes on trying').toBeGreaterThan(20);
    expect(asked, 'and not all the time').toBeLessThan(200);
    seen = false;
    expect(h.heardOut()).toEqual([TEA_SCANNED, TEA_TOTAL]);
  });
});
