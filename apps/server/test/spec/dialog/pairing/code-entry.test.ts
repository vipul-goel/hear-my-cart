import { describe, expect, it } from 'vitest';

import type { ConversationHarness } from '../../../../src/voice/dialog/controller/test-support.js';
import {
  CODE_ATTEMPTS_USED,
  PAIRING_UNAVAILABLE,
} from '../../../../src/voice/templates/pairing/index.js';
import { welcomeChoices } from '../../../../src/voice/templates/welcome.js';
import {
  CODE,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CODE_PROMPT_OR_TYPE,
  LANE_FOUR,
  LONG_MS,
  NO_CODE_HEARD,
  WRONG_CODE,
  callsOf,
  expectNothingAboutBasket,
  inCodeEntry,
  lookup,
} from './pairing-support.js';

/*
 * The code entry of a staffed call (docs/FEATURES.md, F01, its acceptance criteria 2 to 5, 16 and
 * 17, sections 6.2, 7.5 and 8; docs/TEST_PLAN.md, T01; docs/EDGE_CASES.md, EC-PAIR-04 to
 * EC-PAIR-07, EC-PAIR-11 and EC-PAIR-34).
 *
 * The code is exactly six digits and is looked up on the sixth. Every digit typed is part of the
 * code, 1, 2 and 3 included, so no digit is a hotkey and none is read as the connect-or-reject
 * choice. `*` clears the digits typed so far. A partial code is cleared 10 seconds
 * after its last digit and the prompt is said again; that is no attempt. A code that is not accepted
 * says nothing about why, and the prompt follows; after the third, the call says pairing is not
 * available on this call and goes back to the welcome, which says its choices. From the second
 * failure on the prompt also offers typing. Speech that holds no code gets a fixed line, never
 * reaches the model, and leaves the digits typed so far in place.
 */

/** From the last digit of a partial code to its clear, as the default configuration gives it. */
const CODE_IDLE_MS = 10_000;

/** Nothing is said up to 1 ms before `ms` from now, and exactly `lines` then. */
async function saysAt(h: ConversationHarness, ms: number, lines: readonly string[]): Promise<void> {
  await h.settle(ms - 1);
  expect(h.fresh(), `what is said up to ${String(ms - 1)} ms`).toEqual([]);
  await h.settle(1);
  expect(h.fresh(), `what is said at ${String(ms)} ms`).toEqual(lines);
}

describe('[T01][F01] a partial code is cleared 10 seconds after its last digit', () => {
  it('[T01][F01] three digits, then nothing: nothing is said up to 1 ms before 10 seconds, the prompt exactly at 10 seconds, and no code is looked up or counted; the next six digits then form the code', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.press('231');
    await saysAt(h, CODE_IDLE_MS, [CODE_PROMPT]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);
    expect(call.fakes.session.standing(), 'the call').toEqual({
      state: 'unpaired',
      failedAttempts: 0,
    });
    expect(h.inputMode(), 'the input').toBe('codeDigits');

    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows the cleared entry by itself').toEqual([]);

    h.press(CODE);
    await h.settle();
    expect(h.fresh(), 'what the six digits get').toEqual([call.readback]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
    expect(h.intents.calls, 'the model calls').toBe(0);
  });

  it('[T01][F01] the 10 seconds run from the last digit: a digit 9 seconds after the first two starts them again', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.press('23');
    await h.settle(9_000);
    expect(h.fresh(), 'what is said 9 seconds after the first two digits').toEqual([]);
    h.press('1');
    await saysAt(h, CODE_IDLE_MS, [CODE_PROMPT]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);
  });

  it('[T01][F01] after a code that was not accepted, a partial code cleared for want of a digit counts no further attempt', async () => {
    const call = await inCodeEntry();
    const { h } = call;
    h.press(WRONG_CODE);
    await h.settle();
    expect(h.fresh(), 'what the wrong code gets').toEqual([CODE_NOT_ACCEPTED]);
    expect(call.fakes.session.standing(), 'the call after one wrong code').toEqual({
      state: 'unpaired',
      failedAttempts: 1,
    });

    h.press('9');
    await saysAt(h, CODE_IDLE_MS, [CODE_PROMPT_OR_TYPE]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([
      lookup(WRONG_CODE, 'codeNotAccepted'),
    ]);
    expect(call.fakes.session.standing(), 'the call after the clear').toEqual({
      state: 'unpaired',
      failedAttempts: 1,
    });
    expect(h.inputMode(), 'the input').toBe('codeDigits');
  });
});

describe('[T01][F01] the code is looked up on its sixth digit, and star clears it', () => {
  it('[T01][F01] star after four digits clears them: nothing is said or looked up, two more digits look up nothing, and the six digits after the star form the code', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.press('2312*');
    await h.settle();
    expect(h.fresh(), 'what the star gets').toEqual([]);
    expect(callsOf(call.fakes), 'the pairing calls after the star').toEqual([]);

    h.press('23');
    await h.settle();
    expect(h.fresh(), 'what two digits after the star get').toEqual([]);
    expect(callsOf(call.fakes), 'the pairing calls after two digits').toEqual([]);

    h.press('1201');
    await h.settle();
    expect(h.fresh(), 'what the sixth digit after the star gets').toEqual([call.readback]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
    expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'reserved' });
  });

  it('[T01][F01] five digits look up nothing and say nothing, however long they wait short of the clear; the sixth looks the code up once', async () => {
    const call = await inCodeEntry();
    const { h } = call;
    const views = call.views();

    for (const digit of CODE.slice(0, 5)) {
      h.press(digit);
      await h.settle(1_000);
      expect(h.fresh(), `what the digit ${digit} gets`).toEqual([]);
      expect(callsOf(call.fakes), `the pairing calls after the digit ${digit}`).toEqual([]);
    }
    await h.settle(CODE_IDLE_MS - 1_001);
    expect(h.fresh(), 'what is said just before the clear').toEqual([]);
    expect(call.views(), 'reads of the basket while the digits are typed').toBe(views);

    h.press(CODE.slice(5));
    await h.settle();
    expect(h.fresh(), 'what the sixth digit gets').toEqual([call.readback]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
  });

  it('[T01][F01] a 3 typed as the second digit is part of the code: no total is said, the basket is not read, and the code looked up holds the 3', async () => {
    const call = await inCodeEntry();
    const { h } = call;
    const views = call.views();
    expect(CODE[1], 'the second digit of the code').toBe('3');

    h.press('2');
    h.press('3');
    await h.settle();
    expect(h.fresh(), 'what the 3 gets').toEqual([]);
    expect(call.views(), 'reads of the basket').toBe(views);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);

    h.press(CODE.slice(2));
    await h.settle();
    expect(h.fresh(), 'what the sixth digit gets').toEqual([call.readback]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });

  it('[T01][F01] digits of the code are never read as 1 to connect or 2 to cancel: a code ending in 1 is read back and not confirmed, and 1 and 2 typed after a code that was not accepted start the next code', async () => {
    const call = await inCodeEntry();
    const { h } = call;
    expect(WRONG_CODE, 'the wrong code holds 1 and 2').toMatch(/^(?=.*1)(?=.*2)\d{6}$/);
    expect(CODE.at(-1), 'the last digit of the code').toBe('1');

    h.press(WRONG_CODE);
    await h.settle();
    expect(h.fresh(), 'what the wrong code gets').toEqual([CODE_NOT_ACCEPTED]);

    h.press('12');
    await h.settle();
    expect(h.fresh(), 'what 1 and 2 after it get').toEqual([]);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(callsOf(call.fakes), 'the pairing calls after 1 and 2').toEqual([
      lookup(WRONG_CODE, 'codeNotAccepted'),
    ]);

    // The two digits held so far are cleared, so that the next six are the code.
    h.press('*');
    h.press(CODE);
    await h.settle();
    expect(h.fresh(), 'what the code gets').toEqual([call.readback]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([
      lookup(WRONG_CODE, 'codeNotAccepted'),
      lookup(CODE, 'ok'),
    ]);
    expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'reserved' });
  });
});

describe('[T01][F01] speech in the code entry', () => {
  it('[T01][F01] speech after three digits gets the fixed line and never reaches the model; the code entry goes on and the three digits count toward the code', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.press('231');
    h.speak(LANE_FOUR);
    await h.settle();
    expect(h.fresh(), 'what the speech gets').toEqual([NO_CODE_HEARD]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);

    h.press('201');
    await h.settle();
    expect(h.fresh(), 'what the last three digits get').toEqual([call.readback]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
    expect(h.intents.calls, 'the model calls').toBe(0);
  });

  it('[T01][F01] speech before any digit gets the fixed line, nothing more follows by itself, and the code then entered is read back', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.speak(LANE_FOUR);
    await h.settle();
    expect(h.fresh(), 'what the speech gets').toEqual([NO_CODE_HEARD]);
    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows by itself').toEqual([]);

    h.press(CODE);
    await h.settle();
    expect(h.fresh(), 'what the code gets').toEqual([call.readback]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });
});

describe('[T01][F01] a code that is not accepted', () => {
  it('[T01][F01] a wrong code is looked up on its sixth digit and refused: the line says nothing about a store, a lane or a basket, the prompt follows in the same line, one attempt is counted, and the code entry goes on', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.press(WRONG_CODE);
    await h.settle();
    expect(h.fresh(), 'what the wrong code gets').toEqual([CODE_NOT_ACCEPTED]);
    expect(CODE_NOT_ACCEPTED.endsWith(CODE_PROMPT), 'the line ends with the prompt').toBe(true);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([
      lookup(WRONG_CODE, 'codeNotAccepted'),
    ]);
    expect(call.fakes.session.standing(), 'the call').toEqual({
      state: 'unpaired',
      failedAttempts: 1,
    });
    expect(call.fakes.query.view(), 'the basket the call can see').toEqual({
      available: false,
      reason: 'notLinked',
    });
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows by itself').toEqual([]);
    expectNothingAboutBasket(call, h.said());
    expect(h.intents.calls, 'the model calls').toBe(0);
  });

  it('[T01][F01] the third wrong code leads back to the welcome, with the reason and then the choices; 2 again, twice, looks up no fourth code and says that pairing is not available on this call', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.press(WRONG_CODE);
    await h.settle();
    expect(h.fresh(), 'what the first wrong code gets').toEqual([CODE_NOT_ACCEPTED]);
    h.press(WRONG_CODE);
    await h.settle();
    expect(h.fresh(), 'what the second wrong code gets').toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    h.press(WRONG_CODE);
    await h.settle();
    expect(h.fresh(), 'what the third wrong code gets').toEqual([
      CODE_ATTEMPTS_USED,
      welcomeChoices(),
    ]);
    expect(h.inputMode(), 'the input').toBe('menu');
    const threeLookups = [
      lookup(WRONG_CODE, 'codeNotAccepted'),
      lookup(WRONG_CODE, 'codeNotAccepted'),
      lookup(WRONG_CODE, 'codeNotAccepted'),
    ];
    expect(callsOf(call.fakes), 'the pairing calls').toEqual(threeLookups);

    h.press('2');
    await h.settle();
    expect(h.fresh(), 'what 2 gets then').toEqual([PAIRING_UNAVAILABLE, welcomeChoices()]);
    expect(h.inputMode(), 'the input after 2').toBe('menu');
    expect(callsOf(call.fakes), 'the pairing calls after 2').toEqual(threeLookups);

    h.press('2');
    await h.settle();
    expect(h.fresh(), 'what 2 gets once more').toEqual([PAIRING_UNAVAILABLE, welcomeChoices()]);
    expect(callsOf(call.fakes), 'the pairing calls after 2 once more').toEqual(threeLookups);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });
});
