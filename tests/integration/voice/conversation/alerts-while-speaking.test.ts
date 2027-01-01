import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  bargeIn,
  dialIn,
  drain,
  endConversationsAfterEach,
  expectNoCard,
  finishSpeech,
  replyWith,
  say,
  spokenAfter,
  startSolo,
  wait,
  wholeWords,
  type Conversation,
} from './conversation-call.js';

/*
 * An alert that becomes due while the caller speaks, in a whole call (docs/TEST_PLAN.md, T05;
 * docs/FEATURES.md, F03 and section 6.6; docs/EDGE_CASES.md, EC-SPEECH-09). The caller has turned the
 * reading down to the totals and repeat alerts on. An alert, and a line of the reading, wait until the
 * platform reports that the caller has stopped and for the quiet window after that. That report can be
 * lost: then they wait 10 seconds at most after the last sign of the caller, both of them from that
 * sign.
 */

endConversationsAfterEach();

const REPEAT_ALERTS_ON = 'turn on repeat alerts';
/** The longest that speech of which no end is reported holds a line back. */
const MOST_MS = 10_000;
const STEP_MS = 100;
const NEW_TOTAL = 'Your current total is one thousand three hundred eighty rupees.';

/** The caller hears the totals alone, and an alert for each item that is scanned again. */
async function withAlerts(): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  conversation.model.answer(REPEAT_ALERTS_ON, replyWith({ kind: 'alerts', repeats: true }));
  await spokenAfter(conversation, () => say(conversation, 'Only totals.'));
  finishSpeech(conversation);
  const on = await spokenAfter(conversation, () => say(conversation, REPEAT_ALERTS_ON));
  expect(on.join(' '), 'the coffee at two is mentioned').toMatch(wholeWords(COFFEE));
  finishSpeech(conversation);
  await drain(conversation);
  return conversation;
}

/** The platform reports that the caller begins to speak, or has stopped. */
async function speaking(conversation: Conversation, value: 'on' | 'off'): Promise<void> {
  conversation.call.sendInfo({ name: 'clientSpeaking', value });
  await wait(conversation, 0);
}

/** Every line of the call from now on, each with how long after now it was said. */
function linesFrom(conversation: Conversation) {
  const from = conversation.app.scheduler.now();
  let seen = conversation.everyLine().length;
  const said: { readonly ms: number; readonly line: string }[] = [];
  return {
    said,
    /** So much time passes. Each line that comes is heard out at once. */
    async pass(ms: number): Promise<void> {
      for (let passed = 0; passed < ms; passed += STEP_MS) {
        await wait(conversation, STEP_MS);
        const fresh = conversation.everyLine().slice(seen);
        seen += fresh.length;
        for (const line of fresh) said.push({ ms: conversation.app.scheduler.now() - from, line });
        finishSpeech(conversation);
      }
    },
  };
}

const ALERT = /^three packets of instant coffee\b/i;

/** One alert for the third coffee, and then the new total: each once, and nothing else. */
function expectAlertAndTotal(lines: readonly string[]): void {
  expect(lines, lines.join('\n')).toHaveLength(2);
  expect(lines[0]).toMatch(ALERT);
  expect(lines[1]).toBe(NEW_TOTAL);
}

describe('[T05] a scan while the caller speaks, with repeat alerts on and only the totals read', () => {
  it('[T05][F03] the alert waits for the end of the speech and for the quiet window after it, and the total follows it (EC-SPEECH-09)', async () => {
    const conversation = await withAlerts();
    const { alertQuietMs } = conversation.timing;
    await speaking(conversation, 'on');
    conversation.fake.register.scan('COF-I');
    const during = linesFrom(conversation);
    await during.pass(6_000);
    expect(during.said, 'while the caller speaks').toEqual([]);

    await speaking(conversation, 'off');
    const after = linesFrom(conversation);
    await after.pass(alertQuietMs - STEP_MS);
    expect(after.said, 'not before the quiet window is over').toEqual([]);
    await after.pass(10_000);
    expectAlertAndTotal(after.said.map(({ line }) => line));
    expect(after.said[0]?.ms).toBeLessThanOrEqual(alertQuietMs + 2 * STEP_MS);
    expectNoCard(conversation);
  });

  it('[T05][F03] no end of the speech is ever reported: the alert comes 10 seconds after the last sign of the caller, and the total after it does not wait for 10 more (EC-SPEECH-09)', async () => {
    const conversation = await withAlerts();
    await speaking(conversation, 'on');
    const from = linesFrom(conversation);
    conversation.fake.register.scan('COF-I');
    await from.pass(MOST_MS - STEP_MS);
    expect(from.said, 'within the 10 seconds').toEqual([]);
    await from.pass(15_000);
    expectAlertAndTotal(from.said.map(({ line }) => line));
    const [alert, total] = from.said.map(({ ms }) => ms);
    expect(alert).toBeLessThanOrEqual(MOST_MS + 2 * STEP_MS);
    expect(total, 'well before 20 seconds').toBeLessThan(MOST_MS + 5_000);
  });

  it('[T05][F03] the caller cuts a line off and no end is reported: the 10 seconds count from that later sign', async () => {
    const conversation = await withAlerts();
    await speaking(conversation, 'on');
    conversation.fake.register.scan('COF-I');
    const before = linesFrom(conversation);
    await before.pass(5_000);
    bargeIn(conversation);
    const from = linesFrom(conversation);
    await from.pass(MOST_MS - STEP_MS);
    expect([...before.said, ...from.said]).toEqual([]);
    await from.pass(15_000);
    expectAlertAndTotal(from.said.map(({ line }) => line));
    expect(from.said[0]?.ms).toBeLessThanOrEqual(MOST_MS + 2 * STEP_MS);
  });
});
