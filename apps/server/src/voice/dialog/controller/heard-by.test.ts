import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { ON_ITS_WAY_MS, OVER_AFTER_KEY_MS } from '../reading/index.js';
import { createHeardBy, type HeardBy } from './heard-by.js';

/*
 * When the caller has heard what the call said, or has cut it off, for the scans of a demo whose
 * bill is read (docs/FEATURES.md, F06, "Solo mode"). What it means for a scan is tested in whole
 * calls, in `dialog/reading/in-a-call/solo-demo.test.ts`.
 */

const START = 1_000_000;

/** So much after the start that no line said before it is still on its way. */
const LATER = ON_ITS_WAY_MS + 1_000;

interface Lines {
  readonly heard: HeardBy;
  readonly clock: FakeScheduler;
  /** A line is said that takes so long, and sent. Gives its place. */
  readonly say: (takes: number) => number;
  /** How long from now until all of it is over; nothing or less when it is. */
  readonly left: () => number;
}

function lines(): Lines {
  const clock = createFakeScheduler(START);
  const heard = createHeardBy(clock);
  return {
    heard,
    clock,
    say: (takes) => {
      heard.said(takes);
      return heard.place();
    },
    left: () => heard.at() - clock.now(),
  };
}

describe('[F06] when the lines said are over for the caller', () => {
  it('[F06] with no cut and no report it is the time all lines take, one after the other', () => {
    const { clock, say, left, heard } = lines();
    expect(heard.at(), 'nothing was said').toBe(0);
    say(5_000);
    clock.advanceBy(1_000);
    say(3_000);
    expect(left()).toBe(7_000);
    clock.advanceBy(20_000);
    expect(left(), 'over for a while').toBe(-13_000);
    say(2_000);
    expect(left(), 'a line after a silence').toBe(2_000);
  });

  it('[F06] a line reported as finished is over with all before it, and the lines after it count from the report', () => {
    const { heard, clock, say, left } = lines();
    say(5_000);
    const second = say(3_000);
    say(4_000);
    clock.advanceBy(1_000);
    heard.finished(second, true);
    expect(left()).toBe(4_000);
    clock.advanceBy(500);
    heard.finished(5_000, true);
    expect(left(), 'a report of an older line changes nothing').toBe(3_500);
  });

  it('[F06] what is no line of the conversation only moves the time on as it finishes', () => {
    const { heard, clock, say, left } = lines();
    say(5_000);
    const readback = heard.place();
    say(4_000);
    clock.advanceBy(1_000);
    heard.finished(readback, false);
    expect(left(), 'the lines before it are not taken as over').toBe(8_000);
    clock.advanceBy(7_000);
    heard.finished(readback, false);
    expect(left(), 'the line after it counts from there').toBe(4_000);
  });
});

describe('[F06] a cut', () => {
  it('[F06] the line that was cut off is over, and all before it, and what was sent after it counts from the cut', () => {
    const { heard, clock, say, left } = lines();
    say(20_000);
    const second = say(6_000);
    say(3_000);
    clock.advanceBy(2_000);
    heard.cut(second);
    expect(left()).toBe(3_000);
    heard.cut(heard.place());
    expect(left()).toBe(0);
  });

  it('[F06] a cut reported late never moves the time on', () => {
    const { heard, clock, say, left } = lines();
    const only = say(2_000);
    clock.advanceBy(10_000);
    heard.cut(only);
    expect(left()).toBe(-8_000);
  });

  it('[F06] a cut of a line older than one that is over changes nothing', () => {
    const { heard, say, left } = lines();
    const first = say(5_000);
    const second = say(5_000);
    say(4_000);
    heard.cut(second);
    heard.cut(first);
    expect(left()).toBe(4_000);
    heard.finished(first, true);
    expect(left(), 'nor does a report of it').toBe(4_000);
  });
});

describe('[F06] a key', () => {
  it('[F06] what was being said is over half a second after it, with no report at all', () => {
    const { heard, clock, say, left } = lines();
    say(20_000);
    clock.advanceBy(LATER);
    heard.key();
    expect(left()).toBe(OVER_AFTER_KEY_MS);
    heard.key();
    expect(left(), 'the next key of several').toBe(OVER_AFTER_KEY_MS);
  });

  it('[F06] a key after all was said changes nothing', () => {
    const { heard, clock, say, left } = lines();
    say(2_000);
    clock.advanceBy(10_000);
    heard.key();
    expect(left()).toBe(-8_000);
  });

  it('[F06] a line said just before the key may come after it, so it keeps its whole time; the lines before it do not', () => {
    const { heard, clock, say, left } = lines();
    say(20_000);
    clock.advanceBy(LATER);
    say(5_000);
    clock.advanceBy(20);
    heard.key();
    expect(left()).toBe(OVER_AFTER_KEY_MS + 5_000);
    say(4_000);
    expect(left(), 'and the line said for the key comes after it').toBe(OVER_AFTER_KEY_MS + 9_000);
  });

  it('[F06] a line said that long before the key is with the platform by then, and is over', () => {
    const { heard, clock, say, left } = lines();
    say(20_000);
    clock.advanceBy(ON_ITS_WAY_MS - 1);
    heard.key();
    expect(left(), 'a moment too short').toBe(20_000 - ON_ITS_WAY_MS + 1);
    clock.advanceBy(1);
    heard.key();
    expect(left()).toBe(OVER_AFTER_KEY_MS);
  });

  it('[F06] what is reported after the key still holds: a cut ends the line that it names, and a line that finishes is over', () => {
    const { heard, clock, say, left } = lines();
    const early = say(5_000);
    clock.advanceBy(20);
    heard.key();
    const answer = say(4_000);
    expect(left()).toBe(5_000 - 20 + 4_000);
    heard.cut(early);
    expect(left()).toBe(4_000);
    clock.advanceBy(1_500);
    heard.finished(answer, true);
    expect(left()).toBe(0);
  });
});
