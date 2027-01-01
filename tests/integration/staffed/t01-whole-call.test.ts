import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CHECKOUT_COMPLETED,
  CODE_PROMPT,
  CONNECTED,
  DID_NOT_CATCH,
  ITEMS,
  NO_BREAD,
  NUMBER_A,
  ONE_COFFEE,
  ONE_PACKET_SHOWN,
  ON_SCREEN,
  RECOVERY_PROMPT,
  RICE_DISCOUNT,
  SAMPLE_READ,
  SENDING,
  WAITING_FOR_CASHIER,
  aboutItem,
  billNowShows,
  declined,
  expectOutcomeOnce,
  hearBillOut,
  laneReadback,
  menuActions,
  menuItem,
  menuOpened,
  plainAnswer,
  reviewTotal,
  riceDiscountApplied,
  totalLine,
  unreachableAnswer,
  withdrawOffer,
  withdrawn,
  type Caller,
  type Party,
  type SpokenRequest,
  type World,
} from './helpers/index.js';
import { openShop } from '../solo/helpers/index.js';
import { expectNoKey, linkedBySpeech, received } from './spoken-support.js';
import { answer, speakUp } from './t06-spoken-support.js';

/*
 * A whole staffed call, from the welcome to its end (docs/TEST_PLAN.md, T01, T03 and T12;
 * docs/FEATURES.md, sections 3.1, 6.5 and 6.8): once by voice, with no key pressed and none named, and
 * once with keys alone, also with the language model out of reach. One coffee instead of two makes the
 * bill 900 rupees from 1,140, and the rice offer makes it 860. The cashier declines one request, and
 * the caller withdraws one.
 *
 * The playback tracker is the scripted one. Nothing here is evidence for a phone call.
 */

const TOTAL = 'What is my total?';
const STATUS = 'What is the status of my request?';
const UNCLEAR = 'What about that one?';
const TEA = 'How much is the tea?';
const TEA_PRICE = /\btea\b.*\brupees\b/i;

const ONE_LOAF_SHOWN = 'One loaf is on the register.';
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';
/** Asked for once one packet is left, and withdrawn. */
const NO_COFFEE: SpokenRequest = {
  words: 'Ask them to remove the instant coffee.',
  answer: aboutItem('instant coffee', (ref) => ({ kind: 'removeDraft', ref })),
  readback:
    'Instant coffee, 200 g packet. The bill shows one packet. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
};

/** What the caller hears is heard to its end, and nothing follows by itself. */
async function hearAll(world: World, caller: Caller): Promise<void> {
  await caller.hearEverythingOut();
  await world.pass(world.config.timing.coalesceMs);
  expect(caller.heard(), 'nothing more by itself').toEqual([]);
}

/** The cashier marks the basket ready and ends the checkout, and the call ends with it. */
async function finishCheckout(world: World, { cashier, caller }: Party): Promise<void> {
  expect(await cashier.ready()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([reviewTotal(86_000)]);
  await caller.hearOut();
  expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 86_000 });
  expect(await cashier.end()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([CHECKOUT_COMPLETED]);
  await caller.hearOut();
  expect(caller.relay.closeInfo(), 'the call is over').not.toBeNull();
  expect(cashier.bill()).toMatchObject({ state: 'CLOSED', totalPaise: 86_000 });
  expect(world.services.pairing.linkOf(caller.handle)).toBeNull();
}

/** Four requests: applied, declined, withdrawn, applied. */
function expectFourCards({ cashier }: Party): void {
  expect(cashier.cards().map(({ status }) => status)).toEqual([
    'VERIFIED',
    'DECLINED',
    'WITHDRAWN',
    'VERIFIED',
  ]);
  expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
  expect(cashier.quantityOf(ITEMS.bread)).toBe(1);
}

describe('[T01] a whole staffed call by voice', () => {
  it('[T01][T03] welcome to end with no key pressed and none named: a correction, a decline, a withdrawal, a question back, one failure of the model, one cough and one repeat; the caller hears 1,140, 900 and 860 rupees', async () => {
    const at = await linkedBySpeech(NUMBER_A);
    const { world, cashier, caller } = at;
    const { model } = world;
    const party: Party = { cashier, caller };
    const says = (words: string): Promise<string[]> => speakUp(world, caller, words);
    /** The request is read back, heard to its end and confirmed: one more card. */
    const asks = async (request: SpokenRequest): Promise<void> => {
      const cards = cashier.cards().length;
      model.whenAsked(request.words, request.answer);
      expect(await says(request.words)).toEqual([request.readback]);
      await caller.hearReadbackOut();
      expect(cashier.cards(), 'a readback sends nothing').toHaveLength(cards);
      expect(await answer(world, caller, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
      expect(cashier.cards(), 'one yes, one card').toHaveLength(cards + 1);
      await caller.hearOut();
    };

    model.whenAsked(TOTAL, plainAnswer({ kind: 'query', field: 'total' }));
    expect(await says(TOTAL)).toEqual([totalLine(114_000)]);
    await hearAll(world, caller);
    // "Repeat" and the question about the status have no scripted answer: the model is not asked.
    expect(await says('Repeat.')).toEqual([totalLine(114_000)]);
    await hearAll(world, caller);

    // The model gives no usable answer once. The caller says it again.
    model.whenAsked(TEA, unreachableAnswer());
    expect(await says(TEA)).toEqual([RECOVERY_PROMPT]);
    await hearAll(world, caller);
    const teaPrice = aboutItem('tea', (ref) => ({ kind: 'query', field: 'unitPrice', ref }));
    model.whenAsked(TEA, teaPrice);
    const price = await says(TEA);
    expect(price).toEqual([expect.stringMatching(TEA_PRICE)]);
    await hearAll(world, caller);

    // A cough ends a question that is still being worked out, and no words follow it.
    model.whenAsked(
      TEA,
      aboutItem('tea', (ref) => ({ kind: 'query', field: 'unitPrice', ref }), { delayMs: 1_200 }),
    );
    expect(await says(TEA)).toEqual([]);
    caller.relay.interrupt('');
    await world.settle();
    await world.pass(6_000);
    expect(caller.heard()).toEqual([DID_NOT_CATCH]);
    await hearAll(world, caller);

    // Something is asked back, and the request that answers it goes on as ever.
    model.whenAsked(UNCLEAR, plainAnswer({ kind: 'clarify' }));
    const back = await says(UNCLEAR);
    expect(back).toHaveLength(1);
    expect(back[0]).toMatch(/\?$/);
    await hearAll(world, caller);

    await asks(ONE_COFFEE);
    expect(cashier.bill().totalPaise, 'the card alone changes nothing').toBe(114_000);
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, party, billNowShows('one packet', 90_000));

    await asks(NO_BREAD);
    expect(await cashier.decline()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([declined('bread', ONE_LOAF_SHOWN)]);
    await hearAll(world, caller);

    await asks(NO_COFFEE);
    expect(await says(STATUS)).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);
    await caller.hearReadbackOut();
    expect(cashier.card().status, 'an offer withdraws nothing').toBe('DELIVERED');
    expect(await answer(world, caller, 'Yes.')).toEqual([
      withdrawn('instant coffee', ONE_PACKET_SHOWN),
    ]);
    await hearAll(world, caller);

    await asks(RICE_DISCOUNT);
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, party, riceDiscountApplied(86_000));
    expect(await says(TOTAL)).toEqual([totalLine(86_000)]);
    await hearAll(world, caller);

    expectFourCards(party);
    await finishCheckout(world, party);
    expect(received(world, caller, 'dtmf'), 'keys pressed').toBe(0);
    expectNoKey(caller.lines(), 'a line of a call by voice alone');
  });
});

describe('[T12] a whole staffed call with keys alone', () => {
  it.each([
    { how: 'with nothing said', outOfReach: false },
    { how: 'with the model out of reach for everything the caller says', outOfReach: true },
  ])(
    '[T01][T03][T12] $how: 2, the code and 1, then a correction, a decline, a withdrawal, a repeat and the rice offer from the keypad menu; the caller hears 1,140, 900 and 860 rupees',
    async ({ outOfReach }) => {
      const { world } = await openShop();
      const cashier = await world.openLane();
      const caller = await world.dial(NUMBER_A);
      const party: Party = { cashier, caller };
      let failures = 0;

      expect(await cashier.issueCode()).toEqual(APPLIED);
      const press = async (key: string, ...lines: readonly string[]): Promise<void> => {
        expect(await caller.press(key), `the key ${key}`).toEqual(lines);
        await caller.hearReadbackOut();
      };
      /** Words that nothing comes of. A key has acted since the last of them, so no key is named. */
      const saysInVain = async (): Promise<void> => {
        if (!outOfReach) return;
        failures += 1;
        const words = `Please help me with number ${String(failures)} of my list.`;
        world.model.whenAsked(words, unreachableAnswer());
        expect(await caller.say(words)).toEqual([RECOVERY_PROMPT]);
        await caller.hearOut();
      };
      /** The keys right after such a line lead to a request, and a fresh 1 sends it. */
      const chooses = async (steps: readonly (readonly [string, string])[]): Promise<void> => {
        const cards = cashier.cards().length;
        await saysInVain();
        for (const [key, line] of steps) await press(key, line);
        expect(cashier.cards(), 'a readback sends nothing').toHaveLength(cards);
        await press('1', SENDING, ON_SCREEN);
        expect(cashier.cards(), 'one 1, one card').toHaveLength(cards + 1);
      };

      await press('2', CODE_PROMPT);
      await press(cashier.code(), laneReadback(cashier.lane));
      await press('1', WAITING_FOR_CASHIER);
      expect(await cashier.acceptPair()).toEqual(APPLIED);
      expect(caller.heard()).toEqual([CONNECTED]);
      expect(await hearBillOut(world, party), 'the bill, read by itself').toEqual(SAMPLE_READ);

      await press('3', totalLine(114_000));
      await press('7', totalLine(114_000));

      await chooses([
        ['#', menuOpened('Instant coffee, two packets')],
        ['1', menuActions('instant coffee')],
        ['1', NEW_QUANTITY],
        ['1#', ONE_COFFEE.readback],
      ]);
      expect(cashier.bill().totalPaise, 'the card alone changes nothing').toBe(114_000);
      expect(await cashier.approve()).toEqual(APPLIED);
      await expectOutcomeOnce(world, party, billNowShows('one packet', 90_000));
      await press('3', totalLine(90_000));

      const toBread = [
        ['#', menuOpened('Instant coffee, one packet')],
        ['2', menuItem('Rice, one bag')],
        ['2', menuItem('Bread, one loaf')],
        ['1', menuActions('bread')],
      ] as const;
      await chooses([...toBread, ['2', NO_BREAD.readback]]);
      expect(await cashier.decline()).toEqual(APPLIED);
      expect(caller.heard()).toEqual([declined('bread', ONE_LOAF_SHOWN)]);
      await hearAll(world, caller);

      await chooses([
        ['#', menuOpened('Instant coffee, one packet')],
        ['1', menuActions('instant coffee')],
        ['2', NO_COFFEE.readback],
      ]);
      await press('6', ON_SCREEN, withdrawOffer('instant coffee'));
      expect(cashier.card().status, 'an offer withdraws nothing').toBe('DELIVERED');
      await press('1', withdrawn('instant coffee', ONE_PACKET_SHOWN));

      await chooses([
        ['#', menuOpened('Instant coffee, one packet')],
        ['2', menuItem('Rice, one bag')],
        ['1', menuActions('rice')],
        ['4', RICE_DISCOUNT.readback],
      ]);
      expect(await cashier.approve()).toEqual(APPLIED);
      await expectOutcomeOnce(world, party, riceDiscountApplied(86_000));
      await press('3', totalLine(86_000));

      expectFourCards(party);
      await finishCheckout(world, party);
      expect(world.model.asked(), 'the keys ask the model nothing').toHaveLength(failures);
      expect(received(world, caller, 'prompt'), 'what was said').toBe(outOfReach ? 4 : 0);
    },
  );
});
