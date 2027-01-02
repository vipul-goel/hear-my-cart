import { describe, expect, it } from 'vitest';

import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import { INTERRUPT, prompt } from '../../session/playback/test-support.js';
import { createReadingDialog, type ReadingDialog } from './index.js';
import {
  BREAD,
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
 * What the reading had still to tell of the items as the call is about to end (docs/FEATURES.md, F03;
 * `ReadingDialog.untold`): the lines it gives, and what is not among them. Who says them, and when, is in
 * controller/final-bill.test.ts.
 */

const BREAD_AGAIN = 'Bread again. Two loaves now, two hundred rupees.';
const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';

const sampleBill = (): ReadingHarness => readingUnderWay({ lines: SAMPLE_LINES });

describe('[F03] what is untold as the call is about to end', () => {
  it('[F03] an item, a count, a discount and a removal, each in the sentence of the reading', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES.filter(({ sku }) => sku !== TEA) });
    const { register } = h.facades;
    const untold = (edit: () => void): readonly string[] => {
      edit();
      const lines = h.reading.untold();
      h.heardOut();
      return lines;
    };
    expect(h.reading.untold()).toEqual([]);
    expect(untold(() => register.scan(TEA))).toEqual([
      'Tea, two hundred fifty grams, one hundred sixty rupees.',
    ]);
    expect(untold(() => register.setQuantity(COFFEE, 1))).toEqual([
      'Instant coffee. One packet left on your bill, two hundred forty rupees.',
    ]);
    expect(untold(() => register.setDiscount(RICE, 4_000))).toEqual([
      'Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.',
    ]);
    expect(untold(() => register.setDiscount(RICE, 0))).toEqual([
      expect.stringMatching(/^Rice.* four hundred rupees now\.$/u),
    ]);
    expect(untold(() => register.setQuantity(BREAD, 0))).toEqual([
      'Bread was taken off your bill.',
    ]);
  });

  it('[F03] four in a sentence, and as many sentences as it takes: of eleven items none is left out', () => {
    const h = readingHarness({ lines: oneOfEach(11), catalog: longCatalog() });
    h.start();
    const lines = h.reading.untold();
    expect(lines.map((text) => text.split(', and ').length)).toEqual([4, 4, 3]);
    for (const { spokenName } of longCatalog().items.slice(0, 11)) {
      expect(lines.join(' ').toLowerCase(), spokenName).toContain(`${spokenName},`);
    }
  });

  it('[F03] without an offer of the store, the total and what follows the first total', () => {
    const h = readingHarness({
      lines: SAMPLE_LINES,
      reading: { afterFirstTotal: 'You can ask me anything about it.' },
    });
    h.start();
    expect(h.reading.untold()).toEqual([
      'Instant coffee, two packets, four hundred eighty rupees, and rice, four hundred rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees.',
    ]);
  });

  it('[F03] the bill as it is at that moment, also when more was scanned since', () => {
    const h = sampleBill();
    h.facades.register.scan(BREAD);
    expect(h.reading.untold()).toEqual([BREAD_AGAIN]);
    h.facades.register.scan(BREAD);
    h.facades.register.scan(TEA);
    h.facades.register.setQuantity(TEA, 1);
    expect(h.reading.untold()).toEqual(['Bread. Three loaves now, three hundred rupees.']);
  });

  it('[F03] it only reads: asked twice it gives the same, and the reading goes on as it would have', () => {
    const h = sampleBill();
    h.facades.register.scan(BREAD);
    expect(h.reading.untold()).toEqual(h.reading.untold());
    expect(h.fresh()).toEqual([]);
    expect(h.heardOut()).toEqual([
      BREAD_AGAIN,
      'Your current total is one thousand two hundred forty rupees.',
    ]);
    expect(h.reading.untold()).toEqual([]);
  });
});

describe('[F03] what is not among it', () => {
  it('[F03] what the shopper declined, and what they took back with "stop"; what came after that is', () => {
    const declined = sampleBill();
    declined.facades.register.scan(BREAD);
    declined.reading.restDeclined();
    expect(declined.reading.untold()).toEqual([]);
    declined.facades.register.scan(TEA);
    expect(declined.reading.untold()).toEqual([TEA_AGAIN]);

    const stopped = sampleBill();
    stopped.facades.register.scan(BREAD);
    stopped.advance(1_000);
    expect(stopped.fresh()).toEqual([BREAD_AGAIN]);
    stopped.facades.register.scan(COFFEE);
    stopped.hear(INTERRUPT, prompt('Stop.'));
    stopped.reading.stopped(stopped.lastSaid());
    expect(stopped.reading.untold()).toEqual([]);
    stopped.facades.register.scan(TEA);
    expect(stopped.reading.untold()).toEqual([TEA_AGAIN]);
  });

  it('[F03] anything while less than every item is read, before the reading begins, and once it has stopped', () => {
    const h = readingHarness({ lines: SAMPLE_LINES });
    expect(h.reading.untold()).toEqual([]);
    h.start();
    h.heardOut();
    h.facades.register.scan(BREAD);
    const told = (['totals', 'nothing', 'items'] as const).map((level) => {
      h.reading.setLevel(level, h.session);
      return h.reading.untold();
    });
    expect(told).toEqual([[], [], [BREAD_AGAIN]]);
    h.reading.stop();
    expect(h.reading.untold()).toEqual([]);
  });

  it('[F03][T13] anything while the bill cannot be read', () => {
    const h = sampleBill();
    h.facades.register.scan(BREAD);
    for (const reason of ['stale', 'gap'] as const) {
      h.facades.register.setAvailability(reason);
      expect(h.reading.untold(), reason).toEqual([]);
    }
    h.facades.register.setAvailability(null);
    expect(h.reading.untold()).toEqual([BREAD_AGAIN]);
  });

  it('[F03][T05] what is being said now, but what was cut off is among it', () => {
    const h = sampleBill();
    h.facades.register.scan(BREAD);
    h.advance(1_000);
    expect(h.fresh()).toEqual([BREAD_AGAIN]);
    expect(h.reading.untold()).toEqual([]);
    h.hear(INTERRUPT);
    expect(h.reading.untold()).toEqual([BREAD_AGAIN]);
  });

  it('[F03][T05] a line of the reading that waits in the queue has told nothing, and is not sent once the reading stops', () => {
    const h = sampleBill();
    h.facades.register.scan(BREAD);
    const seen: { waiting: number; lines: readonly string[] }[] = [];
    // Between the step in which that line is queued and the one in which it would be sent.
    h.scheduler.schedule(0, () => {
      seen.push({ waiting: h.session.speech.waiting(), lines: h.reading.untold() });
      h.reading.stop();
    });
    expect(h.heardOut()).toEqual([]);
    expect(seen).toEqual([{ waiting: 1, lines: [BREAD_AGAIN] }]);
  });

  it('[F03] a fault gives no lines, throws nothing and is logged with fixed words', () => {
    const h = sampleBill();
    h.facades.register.scan(BREAD);
    const capture = createLineCapture();
    const { query } = h.facades;
    let broken = false;
    const reading: ReadingDialog = createReadingDialog({
      facades: {
        ...h.facades,
        query: {
          ...query,
          view: () => (broken ? { ...query.view(), lines: null as never } : query.view()),
        },
      },
      clock: h.scheduler,
      scheduler: h.scheduler,
      logger: createLogger({ destination: capture.destination }),
      config: h.config,
    });
    reading.start({
      session: h.session,
      workingOut: () => false,
      menuOpen: () => false,
      mayAsk: () => false,
      mayOffer: () => false,
      goOnFrom: () => undefined,
    });
    expect(reading.untold()).toHaveLength(1);
    broken = true;
    expect(reading.untold()).toEqual([]);
    expect(capture.records().filter(({ event }) => event === 'readingFailed')).toEqual([
      expect.objectContaining({ step: 'untold' }),
    ]);
    reading.stop();
  });
});
