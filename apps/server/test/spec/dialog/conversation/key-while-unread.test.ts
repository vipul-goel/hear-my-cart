import { describe, expect, it } from 'vitest';

import {
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { FEED_LOSS, TURN_MS, callsSince } from './call-support.js';

/*
 * A key for a request that waits unread (docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md,
 * T06 and T13). The bill was lost, so the request could not be read back. A 7 gets the line in place
 * of the readback, which names the words to say. A key that does nothing to the request gets a line
 * that names the keys too, chosen as it is said: while the bill still cannot be checked the line in
 * place of the readback, and once it can be checked again a line that says what the caller can do
 * now. The first line would then say something untrue. Only 7, or "repeat", has the request read, and
 * only a fresh yes or 1 after that reading sends it, once.
 */

/** The lines word for word, with speech on and with speech paused. */
const NOT_READ = {
  on: 'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.',
  paused:
    'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.',
} as const;
const BILL_LOST = {
  on: 'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.',
  paused:
    'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.',
} as const;
const BILL_BACK = {
  on: 'That key did not count. Nothing was sent. Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
  paused:
    'That key did not count. Nothing was sent. Press 7 to hear the request again, or 2 to cancel it.',
} as const;

type Speech = keyof typeof BILL_LOST;
const SPEECH = ['on', 'paused'] as const;
const REASONS = ['stale', 'gap'] as const;

/** A yes said now has its beginning reported in time, and comes late enough to count. */
const YES_BEGINS_AFTER_MS = 2_500;
const YES_SPOKEN_MS = 800;

/** Fresh keys at a moment of its own each, so that each gets its own line. */
async function press(h: ConversationHarness, key: string): Promise<string[]> {
  h.press(key);
  await h.settle(TURN_MS);
  return h.fresh();
}

/** The words of the reading the gate waits on. */
function reading(h: ConversationHarness): string {
  const id = h.callSession.gate.pending()?.utteranceId;
  const sent = h.tracker.sent().find((utterance) => utterance.id === id);
  if (sent === undefined) throw new Error('No reading was sent.');
  return sent.text;
}

const submitted = (h: ConversationHarness, mark: number): string[] =>
  callsSince(h, mark).filter((method) => method === 'request.submit');

/**
 * A request to remove the coffee, chosen in the keypad menu and read to its end. Then the bill was
 * lost, and 7 could not read the request: it waits unread. Gives the words of its reading.
 */
async function waitsUnread(
  speech: Speech,
  reason: (typeof REASONS)[number] = 'stale',
): Promise<{ readonly h: ConversationHarness; readonly readback: string }> {
  const h = await staffedCall();
  if (speech === 'paused') await press(h, '*');
  expect(h.callSession.paused()).toBe(speech === 'paused');
  for (const key of ['#', '1', '2']) await press(h, key);
  const readback = reading(h);
  await h.armReadback();
  expect(h.callSession.gate.pending()?.state).toBe('armed');
  h.fresh();
  h.fakes.register.setAvailability(reason);
  await h.settle();
  expect(h.fresh()).toEqual(reason === 'stale' ? [FEED_LOSS] : []);
  expect(await press(h, '7'), 'the request cannot be read').toEqual([NOT_READ[speech]]);
  expect(h.callSession.gate.pending()?.state, 'it waits').toBe('reading');
  return { h, readback };
}

/** The bill can be checked again. The call says nothing of it by itself. */
async function billBack(h: ConversationHarness): Promise<void> {
  h.fakes.register.setAvailability(null);
  await h.settle(TURN_MS);
  h.fresh();
}

describe.each(SPEECH)('[T06] a key for a request that waits unread, with speech %s', (speech) => {
  it.each(REASONS)(
    '[T06] [T13] with the bill lost (%s) and back again: a 1 and a 5 get the line that they did not count, and send nothing',
    async (reason) => {
      const { h } = await waitsUnread(speech, reason);
      await billBack(h);
      const waiting = h.callSession.gate.pending()?.id;
      const mark = h.fakes.calls.length;
      for (const key of ['1', '5']) {
        expect(await press(h, key), `the key ${key}`).toEqual([BILL_BACK[speech]]);
      }
      expect(submitted(h, mark)).toEqual([]);
      expect(h.fakes.requests.sent()).toEqual([]);
      expect(h.callSession.gate.pending()?.id, 'the request still waits').toBe(waiting);
    },
  );

  it('[T06] [T13] while the bill is still lost: the line in place of the readback, with the keys', async () => {
    const { h } = await waitsUnread(speech);
    const mark = h.fakes.calls.length;
    for (const key of ['1', '5']) {
      expect(await press(h, key), `the key ${key}`).toEqual([BILL_LOST[speech]]);
    }
    expect(submitted(h, mark)).toEqual([]);
  });

  it('[T06] [T13] the line fits the moment it is said: a key pressed before the bill is back, and one pressed just before it is lost again', async () => {
    const { h } = await waitsUnread(speech);
    h.press('1');
    h.fakes.register.setAvailability(null);
    await h.settle(TURN_MS);
    expect(h.fresh(), 'the bill is back as the line is said').toEqual([BILL_BACK[speech]]);
    h.press('1');
    h.fakes.register.setAvailability('gap');
    await h.settle(TURN_MS);
    expect(h.fresh(), 'the bill is lost as the line is said').toEqual([BILL_LOST[speech]]);
    expect(h.fakes.requests.sent()).toEqual([]);
  });

  it('[T06] with the bill back, 7 reads the request, and one fresh 1 after it sends it once', async () => {
    const { h, readback } = await waitsUnread(speech);
    await billBack(h);
    expect(await press(h, '1')).toEqual([BILL_BACK[speech]]);
    expect(await press(h, '7'), 'the reading').toEqual([readback]);
    expect(h.fakes.requests.sent(), 'nothing was sent by the reading').toEqual([]);
    await h.armReadback();
    const mark = h.fakes.calls.length;
    await press(h, '1');
    expect(submitted(h, mark)).toEqual(['request.submit']);
    await press(h, '1');
    expect(h.fakes.requests.sent()).toHaveLength(1);
  });

  it('[T06] with the bill back, 2 cancels the request with the line of a 2, and nothing is sent', async () => {
    const { h } = await waitsUnread(speech);
    await billBack(h);
    expect(await press(h, '1')).toEqual([BILL_BACK[speech]]);
    expect(await press(h, '2')).toEqual(['Request cancelled. Nothing was sent.']);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.fakes.requests.sent()).toEqual([]);
  });
});

describe('[T06] a spoken yes for a request that waited unread', () => {
  /** A yes whose beginning is reported, late enough after what was heard last. */
  async function sayYes(h: ConversationHarness): Promise<string[]> {
    await h.settle(YES_BEGINS_AFTER_MS);
    h.callSession.onMessage({ type: 'info', fields: { name: 'clientSpeaking', value: 'on' } });
    await h.settle(YES_SPOKEN_MS);
    h.speak('Yes.');
    await h.settle(TURN_MS);
    return h.fresh();
  }

  it('[T06] with the bill back and the request still unread, a yes sends nothing; 7 reads the request, and a fresh yes after it sends it once', async () => {
    const { h, readback } = await waitsUnread('on');
    await billBack(h);
    expect(await press(h, '1')).toEqual([BILL_BACK.on]);
    await sayYes(h);
    expect(h.fakes.requests.sent(), 'a yes to a request nobody read').toEqual([]);

    const { h: other, readback: again } = await waitsUnread('on');
    await billBack(other);
    expect(await press(other, '1')).toEqual([BILL_BACK.on]);
    expect(await press(other, '7')).toEqual([again]);
    expect(again).toBe(readback);
    await other.armReadback();
    const mark = other.fakes.calls.length;
    await sayYes(other);
    expect(submitted(other, mark)).toEqual(['request.submit']);
    await sayYes(other);
    expect(other.fakes.requests.sent(), 'once').toHaveLength(1);
  });
});
