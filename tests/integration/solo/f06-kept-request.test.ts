import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  ON_SCREEN,
  askAndSend,
  expectOutcomeOnce,
  openTwoLanes,
} from '../staffed/helpers/index.js';
import {
  ASK_ANOTHER,
  ITEMS,
  KEPT_OPEN,
  KEPT_OPEN_PRESS_9,
  NUMBER_A,
  ONE_COFFEE,
  READBACK_STOPPED,
  RECEIVED,
  RECEIVED_ALONE,
  SENDING,
  SPEECH_PAUSED,
  TOO_EARLY,
  askInDemo,
  billNowShows,
  hearWithdrawOffer,
  menuOpened,
  openShop,
  plainAnswer,
  pressUntilSilent,
  sendInDemo,
  startDemo,
  untilSilent,
  withdrawOffer,
  type Caller,
  type Shop,
  type WatchedDemo,
} from './helpers/index.js';

/*
 * A request in a solo demo that the caller looks at with 6 and keeps with 2, over whole calls
 * (docs/FEATURES.md, F06 "Solo mode" and sections 6.2, 6.5, 6.6 and 6.8). While the offer to withdraw
 * waits, 9 does nothing, so 6 does not name it. The line after a 2 names it, wherever 9 reaches the
 * simulated cashier as that line is sent and while the request still waits there. The playback
 * tracker is the scripted one; nothing here is evidence for a live call.
 */

const OFFER = withdrawOffer('instant coffee');
const ONE_PACKET = billNowShows('one packet', 90_000);
const MENU = menuOpened('Instant coffee, two packets');
/** 0 in the item list of the keypad menu. As built. */
const MENU_LEFT = 'You have left the keypad menu.';
/** 9 in the item list of the keypad menu in a solo demo (section 6.8). */
const NOTHING_IN_MENU = 'That key does nothing here. Press 0 to leave the keypad menu.';
/** 2 at the offer, once the request is no longer open as the line is sent. As built. */
const KEPT_CLOSED = 'Nothing was sent. Your request was not withdrawn. Press 6 for its status.';
/** Star at the offer, after the pause message. As built. */
const KEPT_ON_PAUSE = 'Nothing was sent. Your request was not withdrawn.';
/** No key for 45 seconds after the offer. As built. */
const OFFER_TIMED_OUT =
  'The offer to withdraw timed out. Nothing was sent. Your request was not withdrawn.';

/** Longer than the wait after which an interrupted offer is read again. */
const READ_AGAIN_MS = 12_000;

interface Call {
  readonly shop: Shop;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
  /** The bill as text, with its revision, when the request was sent. */
  readonly bill: string;
}

/** A solo caller whose request for one coffee waits for 9. Every line so far was heard out. */
async function withRequestWaiting(): Promise<Call> {
  const shop = await openShop();
  const caller = await startDemo(shop, NUMBER_A);
  const demo = shop.demoOf(caller);
  const bill = JSON.stringify(demo.bill());
  await sendInDemo(shop, caller, ONE_COFFEE);
  return { shop, caller, demo, bill };
}

/** The request waits as it did: the simulated cashier was asked nothing, and the bill is the same. */
function expectWaiting({ demo, bill }: Call): void {
  expect(demo.actions, 'its receipt and no decision').toEqual(['CardRendered']);
  expect(demo.cards.map(({ status }) => status)).toEqual(['QUEUED', 'DELIVERED']);
  expect(JSON.stringify(demo.bill()), 'the bill').toBe(bill);
}

/** The simulated cashier was asked once, and the bill shows one coffee and 90000 paise. */
function expectAppliedOnce({ demo }: Call): void {
  expect(demo.actions, 'one receipt, one approval').toEqual(['CardRendered', 'ApplyRequest']);
  expect(demo.cards.map(({ status }) => status)).toEqual([
    'QUEUED',
    'DELIVERED',
    'APPROVED_PENDING',
    'VERIFIED',
  ]);
  expect(demo.bill()?.totalPaise).toBe(90_000);
  const coffees = demo.bill()?.lines.filter(({ sku }) => sku === ITEMS.coffee.sku);
  expect(coffees?.map(({ quantity }) => quantity)).toEqual([1]);
}

/** 9 reaches the simulated cashier: the request is reviewed once, and the caller hears its outcome. */
async function expectNineReviews(call: Call): Promise<void> {
  expectWaiting(call);
  expect(await pressUntilSilent(call.shop.world, call.caller, '9')).toEqual([
    ONE_PACKET,
    ASK_ANOTHER,
  ]);
  expectAppliedOnce(call);
}

/** 6, the offer heard to its end, 2, and the line that names 9 heard to its end. */
async function keepWithTwo({ shop, caller }: Call): Promise<void> {
  await hearWithdrawOffer(caller, 'instant coffee');
  expect(await pressUntilSilent(shop.world, caller, '2')).toEqual([KEPT_OPEN_PRESS_9]);
}

/** The caller talks over the line that is playing; gives what is said once they are quiet again. */
async function talkOver({ shop, caller }: Call): Promise<string[]> {
  expect(await caller.interrupt(), 'nothing is said over the caller').toEqual([]);
  await shop.world.pass(READ_AGAIN_MS);
  return caller.heard();
}

/**
 * The platform refuses the line that is playing, so that it is queued again, and the caller presses a
 * key just before or just after that. The server reads it all with its clock standing still: the key
 * is handled before the copy is sent. Gives what is said then.
 */
async function refuseLine(
  { shop, caller }: Call,
  { keyBefore, keyAfter }: { readonly keyBefore?: string; readonly keyAfter?: string } = {},
): Promise<string[]> {
  if (keyBefore !== undefined) caller.relay.press(keyBefore);
  caller.relay.platformError('a refused token');
  if (keyAfter !== undefined) caller.relay.press(keyAfter);
  await caller.relay.sync();
  await shop.world.settle();
  return caller.heard();
}

/** 6, then the caller talks over the offer three times: the call stops reading it. */
async function interruptThreeTimes(call: Call): Promise<string[]> {
  const said = await call.caller.press('6');
  for (let times = 0; times < 3; times += 1) said.push(...(await talkOver(call)));
  return said;
}

/** One way to come from 6 to a 2 that keeps the request. */
interface Way {
  readonly how: string;
  readonly ids: string;
  /** Presses 6 and goes on to the 2, and gives every line said, that of the 2 among them. */
  readonly keep: (call: Call) => Promise<string[]>;
  /** The lines before the one for the 2. */
  readonly before: readonly string[];
}

const WAYS: readonly Way[] = [
  {
    how: 'the offer heard to its end',
    ids: '[F06]',
    keep: async ({ caller }) => {
      const said = await caller.press('6');
      await caller.hearReadbackOut();
      return [...said, ...(await caller.press('2'))];
    },
    before: [RECEIVED_ALONE, OFFER],
  },
  {
    how: 'the offer still being said',
    ids: '[F06][T06]',
    keep: async ({ shop, caller }) => {
      const said = await caller.press('6');
      await shop.world.pass(2_000);
      expect(caller.playing(), 'the offer is being said').toContain(OFFER);
      return [...said, ...(await caller.press('2'))];
    },
    before: [RECEIVED_ALONE, OFFER],
  },
  {
    how: 'both before anything is said',
    ids: '[F06][T06]',
    keep: ({ caller }) => caller.press('62'),
    before: [RECEIVED_ALONE],
  },
  {
    how: 'the offer interrupted three times',
    ids: '[F06][T06]',
    keep: async (call) => [...(await interruptThreeTimes(call)), ...(await call.caller.press('2'))],
    before: [RECEIVED_ALONE, OFFER, OFFER, OFFER, READBACK_STOPPED],
  },
  {
    how: 'speech paused before the 6',
    ids: '[F06][T12]',
    keep: async ({ caller }) => {
      const said = await caller.press('*');
      await caller.hearOut();
      said.push(...(await caller.press('6')));
      await caller.hearReadbackOut();
      return [...said, ...(await caller.press('2'))];
    },
    before: [SPEECH_PAUSED, RECEIVED_ALONE, OFFER],
  },
];

describe('[F06] 9 is named where it works: a solo request kept with 2', () => {
  it.each(WAYS)(
    '$ids 6 and 2, $how: 6 does not name 9, the line for the 2 does, and 9 then has the request reviewed once and the bill changed',
    async ({ keep, before }) => {
      const call = await withRequestWaiting();
      const { shop, caller } = call;
      expect(await keep(call), 'every line from the first key on').toEqual([
        ...before,
        KEPT_OPEN_PRESS_9,
      ]);
      expect(await untilSilent(shop.world, caller), 'nothing after it').toEqual([]);
      await expectNineReviews(call);
    },
  );

  it('[F06] the status asked for in speech is answered as 6 is: it does not name 9, the line for the 2 at its offer does, and 9 then has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    const { world } = shop;
    const words = 'What happened to my request?';
    world.model.whenAsked(words, plainAnswer({ kind: 'query', field: 'status' }));
    expect(await caller.say(words)).toEqual([RECEIVED_ALONE, OFFER]);
    await caller.hearReadbackOut();
    expect(await pressUntilSilent(world, caller, '2')).toEqual([KEPT_OPEN_PRESS_9]);
    await expectNineReviews(call);
  });

  it('[F06][T06] 9 while the offer is said, and again once it was heard, does nothing to the request; the line for the 2 then names 9, and the next 9 has it reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    const { world } = shop;
    expect(await caller.press('6')).toEqual([RECEIVED_ALONE, OFFER]);
    expect(await caller.press('9'), '9 while the offer is said').toEqual([]);
    await caller.hearReadbackOut();
    expect(caller.heard(), 'the key did not count').toEqual([TOO_EARLY]);
    expectWaiting(call);
    await caller.hearReadbackOut();
    expect(await pressUntilSilent(world, caller, '9'), '9 while the offer waits').toEqual([]);
    expectWaiting(call);

    expect(await pressUntilSilent(world, caller, '2')).toEqual([KEPT_OPEN_PRESS_9]);
    await expectNineReviews(call);
  });

  it('[F06][T12] 2 and the hash key before the line is sent: the line does not name 9, which has no use in the keypad menu, and the first item follows; once the menu is left, 7 says the line with 9, and 9 has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    await hearWithdrawOffer(caller, 'instant coffee');
    expect(await caller.press('2#')).toEqual([KEPT_OPEN, MENU]);
    await caller.hearEverythingOut();
    expect(await caller.press('9'), '9 in the menu').toEqual([NOTHING_IN_MENU]);
    await caller.hearEverythingOut();
    expectWaiting(call);

    expect(await caller.press('0')).toEqual([MENU_LEFT]);
    await caller.hearEverythingOut();
    expect(await pressUntilSilent(shop.world, caller, '7')).toEqual([KEPT_OPEN_PRESS_9]);
    await expectNineReviews(call);
  });

  it.each([
    { how: 'the offer heard to its end', early: false },
    { how: 'the offer still being said', early: true },
  ])(
    '[F06] 2 and 9 at once, $how: the request is reviewed once, and the line for the 2, sent after that, neither names 9 nor says that the request is still open; 7 says it so again',
    async ({ early }) => {
      const call = await withRequestWaiting();
      const { shop, caller } = call;
      const { world } = shop;
      if (early) expect(await caller.press('6')).toEqual([RECEIVED_ALONE, OFFER]);
      else await hearWithdrawOffer(caller, 'instant coffee');
      expect(await pressUntilSilent(world, caller, '29')).toEqual([
        ONE_PACKET,
        ASK_ANOTHER,
        KEPT_CLOSED,
      ]);
      expectAppliedOnce(call);
      expect(await pressUntilSilent(world, caller, '7')).toEqual([KEPT_CLOSED]);
      expectAppliedOnce(call);
    },
  );

  it('[F06][T06] 2 and 6 at once: a new offer waits as the line for the 2 is sent, so no line names 9, and 9 does nothing; the line for the next 2 names it, and 9 then has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    const { world } = shop;
    await hearWithdrawOffer(caller, 'instant coffee');
    expect(await caller.press('26')).toEqual([KEPT_OPEN, RECEIVED_ALONE, OFFER]);
    await caller.hearReadbackOut();
    expect(await pressUntilSilent(world, caller, '9'), '9 while the new offer waits').toEqual([]);
    expectWaiting(call);

    expect(await pressUntilSilent(world, caller, '2')).toEqual([KEPT_OPEN_PRESS_9]);
    await expectNineReviews(call);
  });

  it('[F06][T12] a platform error after the line for the 2: it is said once more and still names 9; with the keypad menu opened before the copy is sent, the copy does not name it', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    const { world } = shop;
    await hearWithdrawOffer(caller, 'instant coffee');
    expect(await caller.press('2')).toEqual([KEPT_OPEN_PRESS_9]);
    expect(await refuseLine(call)).toEqual([KEPT_OPEN_PRESS_9]);
    expect(await untilSilent(world, caller)).toEqual([]);

    await hearWithdrawOffer(caller, 'instant coffee');
    expect(await caller.press('2')).toEqual([KEPT_OPEN_PRESS_9]);
    expect(await refuseLine(call, { keyBefore: '#' })).toEqual([MENU, KEPT_OPEN]);
    expect(await untilSilent(world, caller)).toEqual([]);
    expectWaiting(call);
  });
});

/** A solo caller at a fresh 1 that sends the request for one coffee: that line is still playing. */
async function withRequestSent(): Promise<Call> {
  const shop = await openShop();
  const caller = await startDemo(shop, NUMBER_A);
  const demo = shop.demoOf(caller);
  const bill = JSON.stringify(demo.bill());
  await askInDemo(shop.world, caller, ONE_COFFEE);
  await caller.hearReadbackOut();
  expect(await caller.press('1')).toEqual([SENDING]);
  return { shop, caller, demo, bill };
}

/** The first receipt is being said, whole. */
async function toTheReceipt({ caller }: Call): Promise<void> {
  await caller.hearOut();
  expect(caller.heard(), 'the first receipt').toEqual([RECEIVED]);
  expect(caller.playing()).toEqual([RECEIVED]);
}

/**
 * The first receipt is made and its line not sent yet. The line goes out on a timer of its own, in
 * the same millisecond: a timer set here falls between the two, and the clock stops at it, because it
 * throws.
 */
async function toTheReceiptNotSaid({ shop, caller, demo }: Call): Promise<void> {
  const { scheduler } = shop.world;
  for (let passed = 0; passed < 2_000 && demo.actions.length === 0; passed += 1) {
    scheduler.schedule(1, () => {
      throw new Error('The clock stops here.');
    });
    await expect(scheduler.advanceByAsync(1)).rejects.toThrow('The clock stops here.');
    await caller.relay.sync();
  }
  expect(demo.actions, 'the receipt is made').toEqual(['CardRendered']);
  expect(caller.unobserved(), 'and not said').toEqual([]);
}

describe('[F06] a receipt that is said again around the offer to withdraw', () => {
  /*
   * An outcome the caller cut into is said again on 6 (section 6.6). That it is said as a line of its
   * own, before the status in the same words, is as built.
   */
  it('[F06][T12] the caller cuts into the first receipt, then 6: the receipt said again and the status do not name 9, the offer follows, the line for the 2 names 9, and 9 has the request reviewed once', async () => {
    const call = await withRequestSent();
    const { shop, caller } = call;
    const { world } = shop;
    await toTheReceipt(call);
    expect(await caller.interrupt()).toEqual([]);
    expect(await caller.press('6')).toEqual([RECEIVED_ALONE, RECEIVED_ALONE, OFFER]);
    await caller.hearReadbackOut();
    expect(await pressUntilSilent(world, caller, '9'), '9 while the offer waits').toEqual([]);
    expect(await pressUntilSilent(world, caller, '2')).toEqual([KEPT_OPEN_PRESS_9]);
    await expectNineReviews(call);
  });

  it('[F06][T12] the caller cuts into the first receipt, then 6 and 2 at once: the receipt said again and the status do not name 9, only the line for the 2 does, and 9 has the request reviewed once', async () => {
    const call = await withRequestSent();
    const { shop, caller } = call;
    await toTheReceipt(call);
    expect(await caller.interrupt()).toEqual([]);
    expect(await caller.press('62')).toEqual([RECEIVED_ALONE, RECEIVED_ALONE, KEPT_OPEN_PRESS_9]);
    expect(await untilSilent(shop.world, caller)).toEqual([]);
    await expectNineReviews(call);
  });

  it.each([
    {
      when: 'being said',
      reach: toTheReceipt,
      atSix: [RECEIVED_ALONE, OFFER],
    },
    {
      when: 'still waiting to be sent',
      reach: toTheReceiptNotSaid,
      atSix: [RECEIVED, RECEIVED_ALONE, OFFER],
    },
  ])(
    '[F06][T12] 6 with the first receipt $when, which is whole, then the caller cuts into everything: the call says the receipt again by itself while the offer waits, without 9, and then the offer; the line for the 2 names 9, and 9 has the request reviewed once',
    async ({ reach, atSix }) => {
      const call = await withRequestSent();
      const { shop, caller } = call;
      const { world } = shop;
      await reach(call);
      expect(await caller.press('6')).toEqual(atSix);
      expect(await talkOver(call), 'said by the call itself').toEqual([RECEIVED_ALONE, OFFER]);
      await caller.hearReadbackOut();
      expect(await pressUntilSilent(world, caller, '9'), '9 while the offer waits').toEqual([]);
      expectWaiting(call);
      expect(await pressUntilSilent(world, caller, '2')).toEqual([KEPT_OPEN_PRESS_9]);
      await expectNineReviews(call);
    },
  );
});

describe('[F06] 7 and the key it names', () => {
  it('[F06][T12] 7 after the line for a 2 says it again, each time with 9, and 9 then has the request reviewed once; 7 after that says the outcome', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    const { world } = shop;
    await keepWithTwo(call);
    expect(await pressUntilSilent(world, caller, '7')).toEqual([KEPT_OPEN_PRESS_9]);
    expect(await pressUntilSilent(world, caller, '7')).toEqual([KEPT_OPEN_PRESS_9]);
    await expectNineReviews(call);
    expect(await pressUntilSilent(world, caller, '7')).toEqual([ONE_PACKET]);
    expectAppliedOnce(call);
  });

  it.each(['79', '97'])(
    '[F06][T12] after the line for a 2, %s at once: the request is no longer open as the repeat is sent, so the repeat neither names 9 nor says that it is, and the request is reviewed once',
    async (keys) => {
      const call = await withRequestWaiting();
      const { shop, caller } = call;
      await keepWithTwo(call);
      expect(await pressUntilSilent(shop.world, caller, keys)).toEqual([
        ONE_PACKET,
        ASK_ANOTHER,
        KEPT_CLOSED,
      ]);
      expectAppliedOnce(call);
    },
  );

  it('[F06][T12] right after the receipt, 7 and a spoken repeat give the status without an offer, so they still name 9, and 9 has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    const { world } = shop;
    expect(await pressUntilSilent(world, caller, '7')).toEqual([RECEIVED]);
    world.model.whenAsked('Please say that again.', plainAnswer({ kind: 'repeat' }));
    const again = await caller.say('Please say that again.');
    expect(await untilSilent(world, caller, again)).toEqual([RECEIVED]);
    await expectNineReviews(call);
  });

  it('[F06][T12] a platform error while 7 says the status: the line is said once more and still names 9, and 9 has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    expect(await caller.press('7')).toEqual([RECEIVED]);
    expect(await refuseLine(call)).toEqual([RECEIVED]);
    expect(await untilSilent(shop.world, caller)).toEqual([]);
    await expectNineReviews(call);
  });

  it.each([
    {
      when: 'just after the error',
      key: { keyAfter: '6' },
      said: [RECEIVED_ALONE, RECEIVED_ALONE, OFFER],
    },
    {
      when: 'just before the error',
      key: { keyBefore: '6' },
      // As built: the copy is queued last, so it is said after the offer.
      said: [RECEIVED_ALONE, OFFER, RECEIVED_ALONE],
    },
  ])(
    '[F06][T12] a platform error while 7 says the status, and 6 $when: neither the line said once more nor the status of the 6 names 9, and the offer is made; 9 does nothing while it waits, the line for the 2 names 9, and 9 then has the request reviewed once',
    async ({ key, said }) => {
      const call = await withRequestWaiting();
      const { shop, caller } = call;
      const { world } = shop;
      expect(await caller.press('7')).toEqual([RECEIVED]);
      expect(await refuseLine(call, key)).toEqual(said);
      await caller.hearReadbackOut();
      expect(await pressUntilSilent(world, caller, '9'), '9 while the offer waits').toEqual([]);
      expectWaiting(call);
      expect(await pressUntilSilent(world, caller, '2')).toEqual([KEPT_OPEN_PRESS_9]);
      await expectNineReviews(call);
    },
  );
});

describe('[F06] an offer to withdraw that ends without a 2 does not name 9', () => {
  it('[F06][T06] the hash key after three interrupted offers: the request is kept and the keypad menu opens, and no line names 9, not even 7 once the menu is left; 9 still has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    expect(await interruptThreeTimes(call)).toEqual([
      RECEIVED_ALONE,
      OFFER,
      OFFER,
      OFFER,
      READBACK_STOPPED,
    ]);
    expect(await caller.press('#')).toEqual([KEPT_OPEN, MENU]);
    await caller.hearEverythingOut();
    expect(await caller.press('0')).toEqual([MENU_LEFT]);
    await caller.hearEverythingOut();
    expect(await pressUntilSilent(shop.world, caller, '7')).toEqual([KEPT_OPEN]);
    await expectNineReviews(call);
  });

  it('[F06][T12] star at the offer: the pause message and that the request was not withdrawn, and 7 says that again; no line names 9, which still has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    const { world } = shop;
    await hearWithdrawOffer(caller, 'instant coffee');
    expect(await pressUntilSilent(world, caller, '*')).toEqual([SPEECH_PAUSED, KEPT_ON_PAUSE]);
    expect(await pressUntilSilent(world, caller, '7')).toEqual([KEPT_ON_PAUSE]);
    await expectNineReviews(call);
  });

  it('[F06][T06] no key for 45 seconds after the offer: the caller hears that it timed out, without 9, and 9 still has the request reviewed once', async () => {
    const call = await withRequestWaiting();
    const { shop, caller } = call;
    await hearWithdrawOffer(caller, 'instant coffee');
    await shop.world.pass(45_000);
    expect(await untilSilent(shop.world, caller, caller.heard())).toEqual([OFFER_TIMED_OUT]);
    await expectNineReviews(call);
  });
});

describe('[F06] a staffed call names no key 9', () => {
  it('[F06][T06] 6 and 2 on a staffed call, the offer heard, cut short, and with the hash key at once: the status on the screen, the offer, and that the request is still open, word for word and never with a 9; 9 is ignored, and the cashier still decides', async () => {
    const { world, a } = await openTwoLanes();
    const { cashier, caller } = a;
    const card = await askAndSend(world, a, ONE_COFFEE);
    await caller.hearEverythingOut();
    const from = caller.lines().length;

    expect(await caller.press('6')).toEqual([ON_SCREEN, OFFER]);
    await caller.hearReadbackOut();
    expect(await pressUntilSilent(world, caller, '2')).toEqual([KEPT_OPEN]);
    expect(await pressUntilSilent(world, caller, '7')).toEqual([KEPT_OPEN]);
    expect(await pressUntilSilent(world, caller, '9'), 'ignored').toEqual([]);

    expect(await caller.press('6')).toEqual([ON_SCREEN, OFFER]);
    expect(await pressUntilSilent(world, caller, '2'), 'the offer cut short').toEqual([KEPT_OPEN]);

    expect(await caller.press('6')).toEqual([ON_SCREEN, OFFER]);
    await caller.hearReadbackOut();
    expect(await caller.press('2#')).toEqual([KEPT_OPEN, MENU]);
    await caller.hearEverythingOut();
    expect(await caller.press('0')).toEqual([MENU_LEFT]);
    await caller.hearEverythingOut();

    const said = caller.lines().slice(from);
    expect(said, 'every line checked above').toHaveLength(12);
    for (const line of said) expect(line, 'no key 9').not.toMatch(/9|\bnine\b/i);
    expect(cashier.card(), 'the card is as it was').toEqual(card);
    expect(await cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, ONE_PACKET);
    expect(cashier.cards()).toHaveLength(1);
  });
});
