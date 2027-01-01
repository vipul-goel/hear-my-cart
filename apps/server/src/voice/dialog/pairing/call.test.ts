import { err } from '@hear-my-cart/domain/kernel';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { VoiceFacades } from '../../../services/facade.js';
import {
  CODE_ATTEMPTS_USED,
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
  WAITING_FOR_CASHIER,
} from '../../templates/pairing/index.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import { conversationParts, createConversationFlow } from '../controller/index.js';
import { conversationHarness, type ConversationHarness } from '../controller/test-support.js';
import { CONNECTED_ALONE } from '../controller/words.js';
import type { DialogDeps } from '../types.js';
import { CODE_NOT_ACCEPTED, CODE_NOT_ACCEPTED_OR_TYPE, CODE_PROMPT } from './test-support.js';

/*
 * The staffed path of a whole phone call, through the real conversation and its real pairing
 * dialog (docs/FEATURES.md, F01 behaviour and acceptance criteria; docs/TRD.md, section 6.7;
 * docs/EDGE_CASES.md, EC-PAIR-07, EC-PAIR-11 to EC-PAIR-15 and EC-PAIR-34): a call session over a
 * fake relay socket, over fake facades of a call that has not paired and whose cashier has handed
 * out one code, with time on the fake scheduler. What the call hears is what was sent to the
 * caller.
 *
 * After each test, every call it built is checked: no line sent before the link says anything
 * about a basket (an item, a unit, an amount or a total), no line but the readback names the lane
 * or the store, and nothing reached the language model. The harness checks the log lines.
 */

/** The code the cashier handed out, and the lane it is for. The lane label holds a digit. */
const CODE = '507381';
const LANE = 'Lane 7Q';
/** The store of the bundled demo catalog. */
const STORE = 'Hear My Cart Demo Store';

/** What the call hears after the code that matches. */
const READBACK = 'That is Lane 7Q at Hear My Cart Demo Store. Shall I connect you?';

/** Words that would tell the caller something about a basket. */
const BASKET_WORDS =
  /\b(?:coffees?|instant|filter|rice|bread|tea|packets?|loaf|loaves|bags?|box(?:es)?|rupees?|paise|total|price|quantity|discount|amount|bill)\b|₹/i;

interface PairingCall {
  readonly h: ConversationHarness;
  /** The fake facades the call's conversation was built over. */
  readonly fakes: FakeFacades;
}

const callsOfThisTest: PairingCall[] = [];

afterEach(() => {
  for (const { h } of callsOfThisTest.splice(0)) {
    const said = h.said();
    const linked = said.indexOf(CONNECTED_ALONE);
    const beforeTheLink = linked === -1 ? said : said.slice(0, linked);
    expect(
      beforeTheLink.filter((line) => BASKET_WORDS.test(line)),
      'lines before the link that tell something about a basket',
    ).toEqual([]);
    expect(
      beforeTheLink.filter(
        (line) => line !== READBACK && (line.includes(LANE) || line.includes(STORE)),
      ),
      'lines but the readback that name the lane or the store',
    ).toEqual([]);
    expect(h.intents.calls, 'requests to the language model').toBe(0);
  }
});

/**
 * A new call that has not paired, over fake facades of its own that accept `CODE` for `LANE`, as
 * the conversation sees them (`facadesOf`). Nothing has been sent yet.
 */
function newCall(facadesOf: (fakes: FakeFacades) => VoiceFacades = (fakes) => fakes): PairingCall {
  const built: FakeFacades[] = [];
  const h = conversationHarness({
    flow: (deps) => {
      const fakes = createFakeFacades({
        clock: deps.clock,
        call: deps.call,
        start: 'unpaired',
        pairing: { code: CODE, lane: LANE },
      });
      built.push(fakes);
      const own: DialogDeps = { ...deps, facades: facadesOf(fakes) };
      return createConversationFlow(own, conversationParts(own));
    },
  });
  const [fakes] = built;
  if (fakes === undefined) throw new Error('The call was not built.');
  const call = { h, fakes };
  callsOfThisTest.push(call);
  return call;
}

/** Moves time on by `ms` and gives the lines sent since the last look. */
async function heard(h: ConversationHarness, ms = 0): Promise<string[]> {
  await h.settle(ms);
  return h.fresh();
}

/** The codes looked up through the session facade, in order. */
function lookups(fakes: FakeFacades): string[] {
  return fakes.calls.flatMap((call) => (call.method === 'session.enterCode' ? [call.code] : []));
}

/** The pairing steps taken through the session facade, in order. */
function pairingSteps(fakes: FakeFacades): string[] {
  return fakes.calls.flatMap((call) =>
    call.method === 'session.enterCode' ||
    call.method === 'session.confirmLane' ||
    call.method === 'session.rejectLane'
      ? [call.method]
      : [],
  );
}

/** From a new call: the welcome, then 2, which leads into the code entry with the prompt. */
async function intoCodeEntry(call: PairingCall): Promise<void> {
  const { h } = call;
  expect(await heard(h), 'the welcome').toEqual([welcome()]);
  h.press('2');
  expect(await heard(h), 'said for 2').toEqual([CODE_PROMPT]);
  expect(h.inputMode(), 'the input in the code entry').toBe('codeDigits');
}

/** Then the code that matches: the lane and the store read back, with 1 and 2 as keys. */
async function intoReadback(call: PairingCall): Promise<void> {
  const { h, fakes } = call;
  await intoCodeEntry(call);
  h.press(CODE);
  expect(await heard(h), 'said for the code').toEqual([READBACK]);
  expect(h.inputMode(), 'the input at the readback').toBe('menu');
  expect(lookups(fakes), 'codes looked up').toEqual([CODE]);
  expect(fakes.session.standing().state, 'where the pairing stands').toBe('reserved');
}

/** Then 1: the call waits for the cashier and hears so. */
async function intoWait(call: PairingCall): Promise<void> {
  const { h, fakes } = call;
  await intoReadback(call);
  h.press('1');
  expect(await heard(h), 'said for 1').toEqual([WAITING_FOR_CASHIER]);
  expect(fakes.session.standing().state, 'where the pairing stands').toBe('confirmed');
}

describe('[F01] the staffed path of a phone call', () => {
  it('[F01] a whole call: 2, the code with speech amid its digits, the readback, 1, the wait, then the cashier’s accept, and only then "Connected." and the items on the bill', async () => {
    expect(CONNECTED_ALONE).toBe('Connected.');
    const call = newCall();
    const { h, fakes } = call;
    await intoCodeEntry(call);

    h.press('507');
    h.speak('Is this the right checkout?');
    expect(await heard(h), 'said for speech in the code entry').toEqual([
      `I did not catch that. ${CODE_PROMPT}`,
    ]);
    expect(lookups(fakes), 'codes looked up before the sixth digit').toEqual([]);
    h.press('381');
    expect(await heard(h), 'said for the code').toEqual([READBACK]);
    expect(h.inputMode(), 'the input at the readback').toBe('menu');

    h.speak('Which shop is that?');
    expect(await heard(h), 'said for speech at the readback').toEqual([READBACK]);
    h.press('1');
    expect(await heard(h), 'said for 1').toEqual([WAITING_FOR_CASHIER]);
    expect(fakes.session.standing().state, 'where the pairing stands').toBe('confirmed');

    h.speak('Hello?');
    expect(await heard(h), 'said for speech in the wait').toEqual([WAITING_FOR_CASHIER]);
    expect(await heard(h, 20_000), 'said in 20 seconds of waiting').toEqual([]);
    expect(h.inputMode(), 'the input in the wait').toBe('menu');

    fakes.pairing.accept();
    expect(await heard(h), 'said as the cashier accepts').toEqual([CONNECTED_ALONE]);
    expect(h.inputMode(), 'the input once linked').toBe('conversation');
    expect(lookups(fakes), 'codes looked up').toEqual([CODE]);
    expect(pairingSteps(fakes), 'pairing steps').toEqual([
      'session.enterCode',
      'session.confirmLane',
    ]);
    expect(h.types(), 'messages sent').not.toContain('end');
    expect((await heard(h, 60_000)).join(' '), 'the bill, which nobody asked for').toMatch(
      /^Instant coffee.*Rice.*Bread.*Tea.*Your current total is one thousand one hundred forty rupees\./u,
    );
  });

  it('[F01] an accept announced before the shopper’s 1, or while the standing is not linked, links nothing and says nothing; the link comes only from the cashier’s accept after 1', async () => {
    const call = newCall();
    const { h, fakes } = call;
    await intoReadback(call);
    fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'pairingLinked' } });
    expect(await heard(h), 'said for an accept before 1').toEqual([]);
    expect(h.inputMode(), 'the input, still at the readback').toBe('menu');

    h.press('1');
    expect(await heard(h), 'said for 1').toEqual([WAITING_FOR_CASHIER]);
    fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'pairingLinked' } });
    expect(await heard(h), 'said for an accept the standing does not show').toEqual([]);
    expect(h.inputMode(), 'the input, still in the wait').toBe('menu');

    fakes.pairing.accept();
    expect(await heard(h), 'said as the cashier accepts').toEqual([CONNECTED_ALONE]);
    expect(h.inputMode(), 'the input once linked').toBe('conversation');
  });

  it('[F01] 2 at the readback leads back to the welcome: not connected, then the choices; nothing is linked, and 2 enters the path again', async () => {
    const call = newCall();
    const { h, fakes } = call;
    await intoReadback(call);
    h.press('2');
    expect(await heard(h), 'said for 2 at the readback').toEqual([NOT_CONNECTED, welcomeChoices()]);
    expect(h.inputMode(), 'the input back at the welcome').toBe('menu');
    expect(pairingSteps(fakes), 'pairing steps').toEqual([
      'session.enterCode',
      'session.rejectLane',
    ]);
    expect(fakes.session.standing().state, 'where the pairing stands').toBe('unpaired');

    h.press('2');
    expect(await heard(h), 'said for 2 at the welcome').toEqual([CODE_PROMPT]);
    expect(h.inputMode(), 'the input in the code entry').toBe('codeDigits');
  });

  it('[F01] the end of the pairing while the call waits leads back to the welcome: pairing did not complete, then the choices; 2 enters the path again', async () => {
    const call = newCall();
    const { h, fakes } = call;
    await intoWait(call);
    fakes.pairing.notCompleted();
    expect(await heard(h), 'said as the pairing ends').toEqual([
      PAIRING_NOT_COMPLETED,
      welcomeChoices(),
    ]);
    expect(h.inputMode(), 'the input back at the welcome').toBe('menu');

    h.press('2');
    expect(await heard(h), 'said for 2 at the welcome').toEqual([CODE_PROMPT]);
    expect(h.inputMode(), 'the input in the code entry').toBe('codeDigits');
    expect(pairingSteps(fakes), 'pairing steps').toEqual([
      'session.enterCode',
      'session.confirmLane',
    ]);
  });

  it('[F01] a code that lapsed while the readback waited, which nothing announces: 1 is refused and leads back to the welcome: pairing did not complete, then the choices', async () => {
    const call = newCall((fakes) => ({
      query: fakes.query,
      draft: fakes.draft,
      request: fakes.request,
      session: {
        standing: () => fakes.session.standing(),
        enterCode: (code) => fakes.session.enterCode(code),
        confirmLane: () => err('notReserved'),
        rejectLane: () => fakes.session.rejectLane(),
        startSolo: () => fakes.session.startSolo(),
        soloSignal: (signal) => fakes.session.soloSignal(signal),
        onMessage: (listener) => fakes.session.onMessage(listener),
      },
    }));
    const { h } = call;
    await intoReadback(call);
    h.press('1');
    expect(await heard(h), 'said for 1').toEqual([PAIRING_NOT_COMPLETED, welcomeChoices()]);
    expect(h.inputMode(), 'the input back at the welcome').toBe('menu');
  });

  it('[F01] three codes not accepted: the line with the prompt again twice, then back to the welcome with the reason and the choices; 2 then says that pairing is not available, with no code entry and no fourth code looked up', async () => {
    const call = newCall();
    const { h, fakes } = call;
    await intoCodeEntry(call);
    h.press('111111');
    expect(await heard(h), 'said for the first code').toEqual([CODE_NOT_ACCEPTED]);
    expect(h.inputMode(), 'the input, still in the code entry').toBe('codeDigits');
    h.press('232323');
    expect(await heard(h), 'said for the second code').toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    h.press('454545');
    expect(await heard(h), 'said for the third code').toEqual([
      CODE_ATTEMPTS_USED,
      welcomeChoices(),
    ]);
    expect(h.inputMode(), 'the input back at the welcome').toBe('menu');

    h.press('2');
    expect(await heard(h), 'said for 2 at the welcome').toEqual([
      PAIRING_UNAVAILABLE,
      welcomeChoices(),
    ]);
    expect(h.inputMode(), 'the input, still at the welcome').toBe('menu');
    expect(lookups(fakes), 'codes looked up').toEqual(['111111', '232323', '454545']);
  });

  it('[F01] a partial code cleared after the idle time gets the prompt again; no code is looked up, and the next full code is read back', async () => {
    const call = newCall();
    const { h, fakes } = call;
    await intoCodeEntry(call);
    h.press('50');
    expect(await heard(h, h.config.timing.codeEntryIdleMs - 1), 'said before the clear').toEqual(
      [],
    );
    expect(await heard(h, 1), 'said as the partial code is cleared').toEqual([CODE_PROMPT]);
    expect(lookups(fakes), 'codes looked up').toEqual([]);
    expect(fakes.session.standing(), 'where the pairing stands').toEqual({
      state: 'unpaired',
      failedAttempts: 0,
    });
    h.press(CODE);
    expect(await heard(h), 'said for the code').toEqual([READBACK]);
    expect(lookups(fakes), 'codes looked up').toEqual([CODE]);
  });
});
