import { describe, expect, it } from 'vitest';

import { CONNECTED } from '../../../../src/voice/dialog/controller/words.js';
import { NO_ACTION_PROMPT_INTERVAL_MS } from '../../../../src/voice/dialog/types.js';
import { notUnderstoodAtWelcome } from '../../../../src/voice/dialog/welcome/index.js';
import {
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  WAITING_FOR_CASHIER,
} from '../../../../src/voice/templates/pairing/index.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import { welcomeChoices } from '../../../../src/voice/templates/welcome.js';
import {
  CODE,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  COFFEE_QUESTION,
  CONFIRMED,
  LANE,
  LANE_FOUR,
  LONG_MS,
  NO_ACTION_HERE,
  NO_CODE_HEARD,
  REJECTED,
  TOTAL_QUESTION,
  WELCOME_NO_ACTION,
  WRONG_CODE,
  atReadback,
  atWelcome,
  callsOf,
  expectNothingAboutBasket,
  inCodeEntry,
  inWait,
  lookup,
  type PairingCall,
} from './pairing-support.js';

/*
 * The store and lane readback and the wait for the cashier on a staffed call (docs/FEATURES.md,
 * F01, its acceptance criteria 1, 2 and 6 to 8, 13 and 17, sections 6.2 and 8; docs/TEST_PLAN.md,
 * T01; docs/EDGE_CASES.md, EC-PAIR-12 to EC-PAIR-15, EC-PAIR-18 and EC-PAIR-35).
 *
 * After a correct code the call reads back the lane and the store. 1 there, also while the readback
 * is still playing, is the shopper's confirmation: the call says it waits for the cashier. 2 there
 * links nothing and leads back to the welcome, with the reason and the choices. In the wait no key
 * acts. The link is live only once the cashier accepts: then, and not before, the call says
 * "Connected. Ask about your bill, for example, what is my total." and the basket is there to ask
 * about. A caller who says nothing after the readback is asked once to say yes or no. When
 * the pairing ends without the accept (the cashier rejects, or 30 seconds pass), the call says
 * pairing did not complete and goes back to the welcome. At the readback and in the wait 8 and 9
 * say nothing; any other key with no action gets "That key does nothing here." and nothing more.
 * Speech that is no answer has the question asked again at the readback, gets a fixed line in the
 * wait, and never reaches the model.
 */

const LINKED_TOTAL = { field: 'total' } as const;

describe('[T01][F01] the store and lane readback', () => {
  it('[T01][F01] a correct code is read back, store and lane, and in the silence after it the call asks once to say yes or no and says nothing else; the lane is reserved, not linked, and the call is in the menu input', async () => {
    const call = await inCodeEntry();
    const { h } = call;

    h.press(CODE);
    await h.settle();
    expect(h.fresh(), 'what the code gets').toEqual([call.readback]);
    expect(call.readback, 'the readback names the lane').toContain(LANE);
    expect(call.readback, 'the readback names the store').toContain(call.fakes.catalog.store.name);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
    expect(call.fakes.session.standing(), 'the call').toEqual({
      state: 'reserved',
      readback: { store: call.fakes.catalog.store.name, lane: LANE },
    });
    expect(call.fakes.query.view(), 'the basket the call can see').toEqual({
      available: false,
      reason: 'notLinked',
    });
    expect(h.inputMode(), 'the input').toBe('menu');

    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows the readback by itself').toEqual(['Please say yes or no.']);
    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows after that').toEqual([]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });

  it('[T01][F01] 2 at the readback links nothing, reveals nothing and leads back to the welcome: the reason, then the choices; a 3 there then gets the welcome’s prompt for a key with no action', async () => {
    const call = await atReadback();
    const { h } = call;

    h.press('2');
    await h.settle();
    expect(h.fresh(), 'what 2 gets').toEqual([NOT_CONNECTED, welcomeChoices()]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), REJECTED]);
    expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'unpaired' });
    expect(call.fakes.query.view(), 'the basket the call can see').toEqual({
      available: false,
      reason: 'notLinked',
    });
    expect(h.inputMode(), 'the input').toBe('menu');

    h.press('3');
    await h.settle();
    expect(h.fresh(), 'what 3 gets at the welcome').toEqual([WELCOME_NO_ACTION]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), REJECTED]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });

  it('[T01][F01] 1 after the readback was heard to the end: the line that the call waits for the cashier, alone; the lane is confirmed, not linked, and nothing follows by itself', async () => {
    const call = await atReadback();
    const { h } = call;
    const readback = h.tracker.sent().find((utterance) => utterance.text === call.readback);
    if (readback === undefined) throw new Error('The readback was not sent.');
    h.tracker.finish(readback.id);
    await h.settle();

    h.press('1');
    await h.settle();
    expect(h.fresh(), 'what 1 gets').toEqual([WAITING_FOR_CASHIER]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
    expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'confirmed' });
    expect(call.fakes.query.view(), 'the basket the call can see').toEqual({
      available: false,
      reason: 'notLinked',
    });
    expect(h.inputMode(), 'the input').toBe('menu');

    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows by itself in the wait').toEqual([]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });

  it('[T01][F01] 1 while the readback is still playing counts the same: the line that the call waits for the cashier, and no product audio', async () => {
    const call = await atReadback();
    const { h } = call;
    const readback = h.tracker.sent().find((utterance) => utterance.text === call.readback);
    if (readback === undefined) throw new Error('The readback was not sent.');
    expect(h.tracker.answer(readback.id), 'the readback, as it plays').toBe('not-finished');

    h.press('1');
    await h.settle();
    expect(h.fresh(), 'what 1 gets').toEqual([WAITING_FOR_CASHIER]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
    expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'confirmed' });
    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows by itself in the wait').toEqual([]);
    expectNothingAboutBasket(call, h.said());
  });
});

describe('[T01][F01] the wait for the cashier', () => {
  it('[T01][F01] the link is live only after both confirmations: in the wait 3 says no total, and only after the cashier accepts does the call say the connected line, after which 3 says the total', async () => {
    const call = await inWait();
    const { h } = call;

    h.press('3');
    await h.settle();
    expect(h.fresh(), 'what 3 gets in the wait').toEqual([NO_ACTION_HERE]);
    await h.settle(NO_ACTION_PROMPT_INTERVAL_MS);
    expect(h.fresh(), 'what follows by itself').toEqual([]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
    const beforeAccept = h.said();

    call.fakes.pairing.accept();
    await h.settle();
    expect(h.fresh(), 'what the accept gets').toEqual([CONNECTED]);
    expect(CONNECTED, 'the connected line').toBe(
      'Connected. Ask about your bill, for example, what is my total.',
    );
    expect(h.inputMode(), 'the input once linked').toBe('conversation');

    h.press('3');
    await h.settle();
    expect(h.fresh(), 'what 3 gets once linked').toEqual([
      queryAnswer(call.fakes.query.view(), LINKED_TOTAL),
    ]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, beforeAccept);
  });

  it('[T01][F01] the end of the pairing after the shopper’s 1 (a reject by the cashier, or no accept in time) leaves the caller with no product information: the reason, then the choices, back at the welcome, where 3 says no total', async () => {
    const call = await inWait();
    const { h } = call;

    call.fakes.pairing.notCompleted();
    await h.settle();
    expect(h.fresh(), 'what the end of the pairing gets').toEqual([
      PAIRING_NOT_COMPLETED,
      welcomeChoices(),
    ]);
    expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'unpaired' });
    expect(call.fakes.query.view(), 'the basket the call can see').toEqual({
      available: false,
      reason: 'notLinked',
    });
    expect(h.inputMode(), 'the input').toBe('menu');

    h.press('3');
    await h.settle();
    expect(h.fresh(), 'what 3 gets at the welcome').toEqual([WELCOME_NO_ACTION]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });
});

/** Every key with no action at the readback but 8 and 9: no key there acts but 1 and 2. */
const READBACK_OTHER_KEYS = ['0', '3', '4', '5', '6', '7', '*', '#'] as const;

/** Every key in the wait but 8 and 9: no key acts there. */
const WAIT_OTHER_KEYS = ['0', '1', '2', '3', '4', '5', '6', '7', '*', '#'] as const;

/** 1 after the key: the call waits for the cashier, as after a readback with nothing in between. */
async function expectOneConfirms(call: PairingCall): Promise<void> {
  call.h.press('1');
  await call.h.settle();
  expect(call.h.fresh(), 'what 1 gets after it').toEqual([WAITING_FOR_CASHIER]);
  expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
}

/** The cashier's accept after the key: the call is connected, as with nothing in between. */
async function expectAcceptConnects(call: PairingCall): Promise<void> {
  call.fakes.pairing.accept();
  await call.h.settle();
  expect(call.h.fresh(), 'what the accept gets after it').toEqual([CONNECTED]);
}

describe('[T01][F01] keys at the readback and in the wait', () => {
  it.each(['8', '9'])(
    '[T01][F01] %s at the readback says nothing and changes nothing; 1 then confirms',
    async (key) => {
      const call = await atReadback();
      const { h } = call;

      h.press(key);
      await h.settle(NO_ACTION_PROMPT_INTERVAL_MS);
      expect(h.fresh(), `what ${key} gets`).toEqual([]);
      expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
      expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'reserved' });
      await expectOneConfirms(call);
    },
  );

  it.each(['8', '9'])(
    '[T01][F01] %s in the wait says nothing and changes nothing; the accept then connects',
    async (key) => {
      const call = await inWait();
      const { h } = call;

      h.press(key);
      await h.settle(NO_ACTION_PROMPT_INTERVAL_MS);
      expect(h.fresh(), `what ${key} gets`).toEqual([]);
      expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
      expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'confirmed' });
      await expectAcceptConnects(call);
    },
  );

  it.each(READBACK_OTHER_KEYS)(
    '[T01][F01] %s at the readback gets "That key does nothing here." only and changes nothing; 1 then confirms',
    async (key) => {
      const call = await atReadback();
      const { h } = call;

      h.press(key);
      await h.settle();
      expect(h.fresh(), `what ${key} gets`).toEqual([NO_ACTION_HERE]);
      await h.settle(NO_ACTION_PROMPT_INTERVAL_MS);
      expect(h.fresh(), 'what follows by itself').toEqual([]);
      expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
      expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'reserved' });
      expect(h.intents.calls, 'the model calls').toBe(0);
      await expectOneConfirms(call);
    },
  );

  it.each(WAIT_OTHER_KEYS)(
    '[T01][F01] %s in the wait gets "That key does nothing here." only and changes nothing; the accept then connects',
    async (key) => {
      const call = await inWait();
      const { h } = call;

      h.press(key);
      await h.settle();
      expect(h.fresh(), `what ${key} gets`).toEqual([NO_ACTION_HERE]);
      await h.settle(NO_ACTION_PROMPT_INTERVAL_MS);
      expect(h.fresh(), 'what follows by itself').toEqual([]);
      expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
      expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'confirmed' });
      expect(h.intents.calls, 'the model calls').toBe(0);
      expectNothingAboutBasket(call, h.said());
      await expectAcceptConnects(call);
    },
  );
});

describe('[T01][F01] speech at the readback and in the wait', () => {
  it('[T01][F01] speech at the readback that is no answer has the question asked again, never reaches the model, and leaves the readback standing: 1 then confirms', async () => {
    const call = await atReadback();
    const { h } = call;

    h.speak(TOTAL_QUESTION);
    await h.settle();
    expect(h.fresh(), 'what the speech gets').toEqual([call.readback]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok')]);
    expect(h.inputMode(), 'the input').toBe('menu');
    await expectOneConfirms(call);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });

  it('[T01][F01] speech in the wait gets the line that the call waits for the cashier, never reaches the model, and changes nothing: the accept then connects', async () => {
    const call = await inWait();
    const { h } = call;

    h.speak(COFFEE_QUESTION);
    await h.settle();
    expect(h.fresh(), 'what the speech gets').toEqual([WAITING_FOR_CASHIER]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([lookup(CODE, 'ok'), CONFIRMED]);
    expect(call.fakes.session.standing(), 'the call').toMatchObject({ state: 'confirmed' });
    expectNothingAboutBasket(call, h.said());
    await expectAcceptConnects(call);
    expect(h.intents.calls, 'the model calls').toBe(0);
  });
});

describe('[T01][F01] nothing about the basket before the link', () => {
  it('[T01][F01] from the welcome to the accept, across a wrong code, speech at every step and keys with no action: no line names an item, a quantity, a price, an amount or a total, the lane and the store are said only in the readback, and the model is never asked', async () => {
    const call = await atWelcome();
    const { h } = call;

    h.speak(COFFEE_QUESTION);
    await h.settle();
    h.press('2');
    await h.settle();
    h.speak(LANE_FOUR);
    await h.settle();
    h.press(WRONG_CODE);
    await h.settle();
    h.press(CODE);
    await h.settle();
    h.speak(TOTAL_QUESTION);
    await h.settle();
    h.press('3');
    await h.settle(NO_ACTION_PROMPT_INTERVAL_MS);
    h.press('1');
    await h.settle();
    h.speak(COFFEE_QUESTION);
    await h.settle();
    h.press('5');
    await h.settle(LONG_MS);

    const beforeLink = h.fresh();
    expect(beforeLink, 'what the caller hears before the link').toEqual([
      notUnderstoodAtWelcome(),
      CODE_PROMPT,
      NO_CODE_HEARD,
      CODE_NOT_ACCEPTED_OR_TYPE,
      call.readback,
      call.readback,
      NO_ACTION_HERE,
      WAITING_FOR_CASHIER,
      WAITING_FOR_CASHIER,
      NO_ACTION_HERE,
    ]);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([
      lookup(WRONG_CODE, 'codeNotAccepted'),
      lookup(CODE, 'ok'),
      CONFIRMED,
    ]);
    expect(h.intents.calls, 'the model calls before the link').toBe(0);
    expectNothingAboutBasket(call, beforeLink);

    call.fakes.pairing.accept();
    await h.settle();
    expect(h.fresh(), 'what the accept gets').toEqual([CONNECTED]);
    expect(h.intents.calls, 'the model calls').toBe(0);
  });
});
