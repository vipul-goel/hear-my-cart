import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  COFFEE_READBACK,
  NUMBER_A,
  ONE_COFFEE,
  SENDING,
  aboutItem,
  expectOutcomeOnce,
  openParty,
  openWorld,
} from '../../../../tests/integration/staffed/helpers/index.js';
import { LOCAL_VALUES } from '../../../../tests/integration/voice/voice-call.js';

/*
 * The latency lines of a whole phone call on a whole server: the lane is paired by keys, a request
 * is asked for in words, sent with a key and approved at the register, and the call tells of the
 * change. The log holds the caller's handle and the request on other lines; a latency line holds
 * nothing of the call. The world's own checks of the whole log run as the test ends.
 */

const ONE_PACKET_NOW = 'Your bill now shows one packet. Your current total is nine hundred rupees.';

describe('[F10] the latency lines of a whole phone call', () => {
  it('[F10] hold the level, the time, the message, the measure and the duration, and nothing of the call', async () => {
    const world = await openWorld();
    const a = await openParty(world, NUMBER_A);

    world.model.whenAsked(
      ONE_COFFEE.words,
      aboutItem('instant coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 }), {
        delayMs: 400,
      }),
    );
    expect(await a.caller.say(ONE_COFFEE.words)).toEqual([]);
    await world.pass(400);
    expect(a.caller.heard()).toEqual([COFFEE_READBACK]);
    await a.caller.hearReadbackOut();
    expect((await a.caller.press('1'))[0]).toBe(SENDING);
    const card = a.cashier.card();
    await a.caller.hearOut();
    expect(await a.cashier.approve(card)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, ONE_PACKET_NOW);

    const records = world.capture.records();
    const latency = records.filter(({ msg }) => msg === 'latency');
    const written = latency.map(({ time, ...rest }) => {
      expect(time).toEqual(expect.any(Number));
      return rest;
    });
    expect(written).toEqual([
      { level: 30, measure: 'reply', durationMs: 400, msg: 'latency' },
      {
        level: 30,
        measure: 'correction',
        durationMs: world.config.timing.coalesceMs,
        msg: 'latency',
      },
    ]);

    const codes = a.cashier
      .framesOf('PairingState')
      .flatMap(({ code }) => (code === null ? [] : [code]));
    expect(codes.length, 'the call was paired with a code').toBeGreaterThan(0);
    const cookie = a.cashier.cookie;
    const identifiers = [
      a.caller.number,
      a.caller.number.slice(1),
      a.caller.callSid,
      a.caller.handle,
      a.caller.relayToken,
      ...a.caller.spoken().filter((words) => words.length > 3),
      ...codes,
      cookie,
      cookie.slice(cookie.indexOf('=') + 1),
      card.requestId,
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ];
    // Without the time, whose digits could match a code by chance.
    const text = JSON.stringify(written);
    for (const identifier of identifiers) {
      expect(identifier.length).toBeGreaterThan(3);
      expect(text).not.toContain(identifier);
    }
    expect(
      records.some((record) => record.call === a.caller.handle),
      'the handle is on other lines, so the log of this call was searched',
    ).toBe(true);
  });
});
