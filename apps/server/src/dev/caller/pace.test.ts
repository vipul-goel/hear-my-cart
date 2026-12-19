import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  MIN_SENTENCE_MS,
  MORE_MARK,
  READING_MS_PER_WORD,
  createLineShower,
  readingTimeMs,
  splitSentences,
} from './pace.js';

const READBACK =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? After this message, press 1 to send it, 2 to cancel, or 7 to hear it again.';

describe('the sentences of a line', () => {
  it('[F10] a line is split at a sentence end followed by space, and nowhere else', () => {
    expect(splitSentences(READBACK)).toEqual([
      'Instant coffee, 200 g packet.',
      'Ask the cashier to change two packets to one?',
      'After this message, press 1 to send it, 2 to cancel, or 7 to hear it again.',
    ]);
    expect(splitSentences('It costs 2.50 today! Is that all')).toEqual([
      'It costs 2.50 today!',
      'Is that all',
    ]);
    expect(splitSentences('You can say "help." Or press 0.')).toEqual([
      'You can say "help."',
      'Or press 0.',
    ]);
  });

  it('[F10] a line always has at least one sentence, and a sentence is one line of text', () => {
    expect(splitSentences(' One.\nTwo\nthree. ')).toEqual(['One.', 'Two three.']);
    expect(splitSentences(' ')).toEqual(['']);
  });

  it('[F10] a sentence takes its words at reading pace, and never less than the least time', () => {
    expect(READING_MS_PER_WORD).toBe(160);
    expect(MIN_SENTENCE_MS).toBe(400);
    expect(readingTimeMs('Yes.')).toBe(400);
    expect(readingTimeMs('')).toBe(400);
    expect(readingTimeMs('Your current total is nine hundred rupees.')).toBe(7 * 160);
  });
});

describe('showing lines', () => {
  function shower() {
    const scheduler = createFakeScheduler();
    const events: { readonly at: number; readonly what: string | number }[] = [];
    const lines = createLineShower({
      scheduler,
      print: (sentence) => events.push({ at: scheduler.now(), what: sentence }),
      shown: (line) => events.push({ at: scheduler.now(), what: line }),
    });
    return { scheduler, events, lines };
  }

  it('[F10] prints each sentence at the end of its time, "(more)" on all but the last, and reports the line once, after the last', () => {
    const { scheduler, events, lines } = shower();
    lines.show(4, READBACK);
    scheduler.advanceBy(5 * 160 - 1);
    expect(events).toEqual([]);
    expect(lines.busy).toBe(true);
    scheduler.advanceBy(60_000);
    expect(events).toEqual([
      { at: 800, what: `Instant coffee, 200 g packet.${MORE_MARK}` },
      { at: 2_240, what: `Ask the cashier to change two packets to one?${MORE_MARK}` },
      {
        at: 4_960,
        what: 'After this message, press 1 to send it, 2 to cancel, or 7 to hear it again.',
      },
      { at: 4_960, what: 4 },
    ]);
    expect(lines.busy).toBe(false);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F10] shows queued lines one after another, in the order they came', () => {
    const { scheduler, events, lines } = shower();
    lines.show(1, 'Sending your request.');
    lines.show(2, 'One moment. Done.');
    scheduler.advanceBy(60_000);
    expect(events).toEqual([
      { at: 480, what: 'Sending your request.' },
      { at: 480, what: 1 },
      { at: 880, what: `One moment.${MORE_MARK}` },
      { at: 1_280, what: 'Done.' },
      { at: 1_280, what: 2 },
    ]);
  });

  it('[F10] once stopped it shows and reports nothing more, and leaves no timer', () => {
    const { scheduler, events, lines } = shower();
    lines.show(1, 'One moment. Done.');
    scheduler.advanceBy(400);
    lines.stop();
    lines.show(2, 'Too late.');
    expect(lines.busy).toBe(false);
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advanceBy(60_000);
    expect(events).toEqual([{ at: 400, what: `One moment.${MORE_MARK}` }]);
  });
});
