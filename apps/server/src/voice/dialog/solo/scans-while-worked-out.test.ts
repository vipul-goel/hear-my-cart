import { describe, expect, it } from 'vitest';

import { BREAD, COFFEE, RICE, TEA, wordsResolver } from '../controller/key-lines-support.js';
import { TOTAL_QUESTION } from '../controller/key-sentence-support.js';
import { conversationHarness, type ConversationHarness } from '../controller/test-support.js';
import { SOLO_STARTED } from '../controller/words.js';
import type { Resolution } from '../types.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { heardAll } from './test-support.js';

/*
 * The scans of a solo demo while words of the caller are worked out, on a whole call
 * (docs/FEATURES.md, F06, "Solo mode"; docs/TEST_PLAN.md, T02): also once sounds near the phone could
 * hold a scan back no longer, 20 seconds after the first of them, no item is scanned before a caller
 * who spoke for so long has the answer, and noise that is taken for words still cannot stop the scans.
 * The model is a test resolver that takes as long as the test says.
 */

const START_MS = estimatedSpeakingMs(SOLO_STARTED);
/** The first sound: half a second after the first scan. */
const FIRST_MS = START_MS + 1_500;
const MODEL_MS = 3_000;
const WORDS = 'marmalade and gherkins';

interface Demo {
  readonly h: ConversationHarness;
  /** Moves time on to `ms` after the start line. */
  readonly to: (ms: number) => Promise<void>;
  /** When each item was scanned, after the start line. */
  readonly scans: () => number[];
}

/** A solo demo whose every utterance takes `MODEL_MS` to work out, and then is this. */
async function demo(resolution: Resolution): Promise<Demo> {
  const h = conversationHarness({
    spokenOnBasket: true,
    lines: [],
    toScan: [COFFEE, RICE, COFFEE, BREAD, TEA],
    parts: (real, deps) => ({
      ...real,
      resolver: {
        ...wordsResolver(),
        resolve: () =>
          new Promise<Resolution>((resolve) => {
            deps.scheduler.schedule(MODEL_MS, () => {
              resolve(resolution);
            });
          }),
      },
    }),
  });
  await h.settle();
  heardAll(h);
  h.press('1');
  await h.settle();
  h.fresh();
  const at = h.scheduler.now();
  const scanned: number[] = [];
  h.fakes.query.onNotice((notice) => {
    if (notice.kind !== 'applied' || notice.event.kind !== 'lineChanged') return;
    if (notice.event.payload.cause === 'scan') scanned.push(h.scheduler.now() - at);
  });
  return { h, to: (ms) => h.settle(at + ms - h.scheduler.now()), scans: () => [...scanned] };
}

describe('[T02][F06] no item is scanned while words are worked out', () => {
  it('[T02][F06] a caller who speaks for 18 seconds and is then worked out for 3: the answer first, and the next item a second after it', async () => {
    const d = await demo(TOTAL_QUESTION);
    for (let at = FIRST_MS; at < FIRST_MS + 18_000; at += 1_000) {
      await d.to(at);
      d.h.speak(WORDS, false);
    }
    await d.to(FIRST_MS + 18_000);
    d.h.speak(WORDS);
    await d.to(FIRST_MS + 18_000 + MODEL_MS - 1);
    expect(d.scans(), 'before the answer').toEqual([START_MS + 1_000]);
    await d.to(FIRST_MS + 18_000 + MODEL_MS);
    await d.h.settle();
    const answer = d.h.fresh().at(-1) ?? '';
    expect(answer).toContain('Your current total is');
    const over = FIRST_MS + 18_000 + MODEL_MS + estimatedSpeakingMs(answer);
    await d.to(over + 900);
    expect(d.scans(), 'while the answer is said').toEqual([START_MS + 1_000]);
    await d.to(over + 1_300);
    expect(d.scans()).toHaveLength(2);
  });

  it('[T02][F06] noise that is taken for words every 2 seconds, each in place of the one before: an item 30 seconds after the first at the latest, and so each time', async () => {
    const d = await demo({ kind: 'recover', reason: 'timeout' });
    for (let at = FIRST_MS; at < FIRST_MS + 70_000; at += 2_000) {
      await d.to(at);
      d.h.speak(WORDS);
    }
    const [, second = 0, third = 0] = d.scans();
    expect(second).toBe(FIRST_MS + 30_000);
    // The words that come next are 2 seconds after that, at most.
    expect(third).toBeGreaterThan(second);
    expect(third).toBeLessThanOrEqual(second + 32_000);
  });
});
