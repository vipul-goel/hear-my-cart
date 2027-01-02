import { isPaise } from '@hear-my-cart/domain/money';
import { amountInWords } from '@hear-my-cart/server/voice/templates';
import { describe, expect, it } from 'vitest';

import { NOT_COUNTED, SAY_YES_OR_NO } from '../t06-spoken-support.js';
import {
  APPLIED,
  BREAD_PRICE,
  BRISK_WORD_MS,
  CHECKOUT_COMPLETED,
  CODE_ATTEMPTS_USED,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CONFIRMED_BILL_UNAVAILABLE,
  DECLINED_BILL_UNAVAILABLE,
  DRAFT_TIMED_OUT,
  FEED_LOST,
  ITEMS,
  KEY_AFTER_INTERRUPTION,
  LANE_CANCELLED,
  LANE_RESET,
  NOT_CONNECTED,
  NO_BREAD,
  NO_REQUEST_SENT,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  ONE_FILTER_COFFEE,
  ON_SCREEN,
  PAIRING_NOT_COMPLETED,
  READBACK_STOPPED,
  READBACK_WITHHELD,
  READBACK_WITHHELD_WITH_KEYS,
  READY_TOTAL_STALE,
  REQUEST_ALREADY_OPEN,
  REQUEST_CANCELLED,
  REVIEW_WITHDRAWN,
  RICE_DISCOUNT,
  RICE_DISCOUNT_ALREADY,
  SPOKEN_AMOUNTS,
  SPEECH_IN_CODE_ENTRY,
  SPEECH_PAUSED,
  SPEECH_RESUMED,
  TOO_MANY_CODES,
  TWO_PACKETS_SHOWN,
  WAITING_FOR_CASHIER,
  WELCOME_CHOICES,
  alreadyRemoved,
  askAndSend,
  askFor,
  billNowShows,
  draftLineChanged,
  endBlocked,
  inWords,
  laneReadback,
  noLongerReady,
  offerReviewed,
  openParty,
  openTwoLanes,
  openWorld,
  readyBlocked,
  reviewTotal,
  reviewWithdrawn,
  unconfirmedAtLaneEnd,
  withdrawOffer,
  withdrawn,
} from './index.js';

/*
 * The fixed sentences against the call, so that a test that expects one fails for its own reason and
 * not for a slip in the words.
 */

describe('[T03] the amounts written out by hand', () => {
  it('[T03] each is worded as the call says it, and an amount with no words written out throws', () => {
    for (const [paise, words] of SPOKEN_AMOUNTS) {
      expect(isPaise(paise) ? amountInWords(paise) : null, String(paise)).toBe(words);
    }
    expect(() => inWords(114_001)).toThrow('No words are written out for 114001 paise.');
  });
});

describe('[T01] the sentences of pairing', () => {
  it('[T01] a refused code, the last attempt, speech, a cancelled readback, a rejected and a lapsed caller', async () => {
    const world = await openWorld();
    const cashier = await world.openLane();
    const caller = await world.dial(NUMBER_A);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    const wrong = cashier.code() === '000000' ? '000001' : '000000';

    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await caller.say('my code')).toEqual([SPEECH_IN_CODE_ENTRY]);
    expect(await caller.press(wrong)).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    expect(await caller.say('which shop is that')).toEqual([laneReadback(cashier.lane)]);
    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    expect(await cashier.rejectPair()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([PAIRING_NOT_COMPLETED, WELCOME_CHOICES]);

    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    expect(await caller.press('2')).toEqual([NOT_CONNECTED, WELCOME_CHOICES]);

    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    await world.pass(30_000);
    expect(caller.heard()).toEqual([PAIRING_NOT_COMPLETED, WELCOME_CHOICES]);

    const other = await world.dial(NUMBER_B);
    expect(await other.press('2')).toEqual([CODE_PROMPT]);
    expect(await other.press('111111')).toEqual([CODE_NOT_ACCEPTED]);
    expect(await other.press('222222')).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    expect(await other.press('333333')).toEqual([CODE_ATTEMPTS_USED, WELCOME_CHOICES]);
  });

  it('[T01] too many codes from one number', async () => {
    const world = await openWorld({ env: { PAIR_ATTEMPTS_PER_WINDOW: '1' } });
    const caller = await world.dial(NUMBER_A);
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await caller.press('111111')).toEqual([CODE_NOT_ACCEPTED]);
    expect(await caller.press('222222')).toEqual([TOO_MANY_CODES, WELCOME_CHOICES]);
  });
});

describe('[T06] the sentences of a readback', () => {
  it('[T06] cancelled, timed out, out of date, and cut off three times', async () => {
    const { world, a } = await openTwoLanes();
    const { caller, cashier } = a;
    expect(await caller.press('6')).toEqual([NO_REQUEST_SENT]);
    await caller.hearOut();

    await askFor(world, a, NO_BREAD);
    await caller.hearOut();
    expect(await caller.press('2')).toEqual([REQUEST_CANCELLED]);
    await caller.hearOut();

    await askFor(world, a, NO_BREAD);
    await caller.hearOut();
    await world.pass(45_000);
    expect(caller.heard()).toEqual([SAY_YES_OR_NO, DRAFT_TIMED_OUT]);
    await caller.hearOut();

    await askFor(world, a, NO_BREAD);
    expect(await cashier.setQuantity(ITEMS.bread, 2)).toEqual(APPLIED);
    expect(caller.heard()).toEqual([draftLineChanged('Bread')]);
    await caller.hearEverythingOut();
    expect(caller.heard(), 'nothing of the change itself').toEqual([]);
    expect(await cashier.setQuantity(ITEMS.bread, 1)).toEqual(APPLIED);
    await world.pass(10_000);
    await caller.hearEverythingOut();
    expect(caller.heard(), 'a change nobody asked to hear of').toEqual([]);

    await askFor(world, a, NO_BREAD);
    const { alertQuietMs } = world.config.timing;
    expect(await caller.interrupt()).toEqual([]);
    expect(await caller.press('1'), 'nothing is said over the caller').toEqual([]);
    await world.pass(alertQuietMs);
    expect(caller.heard()).toEqual([KEY_AFTER_INTERRUPTION]);
    await world.pass(10_000);
    expect(caller.heard()).toEqual([NO_BREAD.readback]);
    for (const readback of [[NO_BREAD.readback], [READBACK_STOPPED]]) {
      expect(await caller.interrupt()).toEqual([]);
      await world.pass(12_000);
      expect(caller.heard()).toEqual(readback);
    }
    expect(await caller.press('2')).toEqual([REQUEST_CANCELLED]);
    expect(cashier.cards()).toEqual([]);
  });

  it('[T06] a 1 while the last words are still worked out, and a bill that cannot be checked', async () => {
    const { world, a } = await openTwoLanes();
    const { caller, cashier } = a;
    await askFor(world, a, NO_BREAD);
    await caller.hearReadbackOut();
    world.model.timesOutWhenAsked('Hold on a moment.');
    expect(await caller.say('Hold on a moment.')).toEqual([]);
    const told = await caller.press('1');
    await world.pass(world.config.timing.alertQuietMs);
    expect([...told, ...caller.heard()]).toEqual([NOT_COUNTED.draft, NO_BREAD.readback]);
    expect(cashier.cards()).toEqual([]);
    expect(await caller.press('2')).toEqual([REQUEST_CANCELLED]);
    await world.pass(world.config.timing.modelTimeoutMs);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([]);

    await askFor(world, a, NO_BREAD);
    await caller.hearOut();
    cashier.stopHeartbeats();
    await world.pass(world.config.timing.staleAfterMs);
    expect(caller.heard()).toEqual([SAY_YES_OR_NO, FEED_LOST]);
    await caller.hearOut();
    expect(await caller.press('7')).toEqual([READBACK_WITHHELD]);
  });

  it('[T06] a 1 for a request that could not be read, because the bill cannot be checked', async () => {
    const { world, a } = await openTwoLanes();
    const { caller, cashier } = a;
    caller.wordMs = BRISK_WORD_MS;
    // The bill is lost early in the readback, so that the request still waits when the 1 comes.
    cashier.stopHeartbeats();
    await world.pass(world.config.timing.staleAfterMs - 5_000);
    await askFor(world, a, NO_BREAD);
    await world.pass(5_000);
    expect(caller.heard()).toEqual([FEED_LOST]);
    await caller.hearReadbackOut();
    expect(await caller.press('7')).toEqual([READBACK_WITHHELD]);
    await caller.hearOut();
    const told = await caller.press('1');
    await world.pass(world.config.timing.alertQuietMs);
    expect([...told, ...caller.heard()]).toEqual([READBACK_WITHHELD_WITH_KEYS]);
    expect(cashier.cards()).toEqual([]);
  });
});

describe('[T10] the sentences of a request and its end', () => {
  it('[T10] withdrawn, blocking Ready, already open, and met by hand', async () => {
    const { world, a } = await openTwoLanes();
    const { caller, cashier } = a;
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    expect(await caller.say(NO_BREAD.words)).toEqual([REQUEST_ALREADY_OPEN]);
    await caller.hearOut();
    expect((await cashier.ready()).outcome).toBe('rejected');
    expect(caller.heard()).toEqual([readyBlocked('instant coffee')]);
    await caller.hearOut();
    expect(await caller.press('6')).toEqual([ON_SCREEN, withdrawOffer('instant coffee')]);
    await caller.hearReadbackOut();
    expect(await caller.press('1')).toEqual([withdrawn('instant coffee', TWO_PACKETS_SHOWN)]);
    await caller.hearOut();

    await askAndSend(world, a, RICE_DISCOUNT);
    await caller.hearOut();
    expect(await cashier.closeReview()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([offerReviewed('rice')]);
    await caller.hearOut();

    await askAndSend(world, a, RICE_DISCOUNT);
    await caller.hearOut();
    expect(await cashier.applyRiceOffer()).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    expect(caller.heard()).toEqual([RICE_DISCOUNT_ALREADY]);
    await caller.hearEverythingOut();
    expect(caller.heard(), 'the outcome once').toEqual([]);

    await askAndSend(world, a, NO_BREAD);
    await caller.hearOut();
    expect(await cashier.setQuantity(ITEMS.bread, 0)).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    expect(caller.heard()).toEqual([alreadyRemoved('Bread')]);
  });
});

describe('[T13] the sentences of a lane that is out of date', () => {
  it('[T13] decided while the bill cannot be read to the caller', async () => {
    const { world, a, b } = await openTwoLanes();
    const { staleAfterMs, coalesceMs } = world.config.timing;
    for (const [party, request] of [
      [a, ONE_COFFEE],
      [b, ONE_FILTER_COFFEE],
    ] as const) {
      await askAndSend(world, party, request);
      await party.caller.hearOut();
    }
    a.cashier.stopHeartbeats();
    await world.pass(staleAfterMs);
    expect(a.caller.heard()).toEqual([FEED_LOST]);
    await a.caller.hearOut();
    expect(await a.cashier.decline()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([DECLINED_BILL_UNAVAILABLE]);

    // Verified while the lane is live, which it no longer is when the outcome is due.
    b.cashier.stopHeartbeats();
    await world.pass(staleAfterMs - 100);
    expect(await b.cashier.approve()).toEqual(APPLIED);
    expect(b.cashier.card().status).toBe('VERIFIED');
    await world.pass(coalesceMs);
    await b.caller.hearEverythingOut();
    expect(b.caller.heard()).toEqual([FEED_LOST, CONFIRMED_BILL_UNAVAILABLE]);
  });
});

describe('[T11] the sentences of Ready and End', () => {
  it('[T11] Ready, a change after it, and End', async () => {
    const { world, a } = await openTwoLanes();
    const { caller, cashier } = a;
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([reviewTotal(114_000)]);
    await caller.hearOut();
    expect(await cashier.scan(ITEMS.bread)).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    expect(caller.heard()).toEqual([reviewWithdrawn(124_000)]);
    // Pressed over it: the bread is read after it, and is what 7 says from then on.
    expect(await caller.press('7')).toEqual([noLongerReady(124_000)]);
    await caller.hearEverythingOut();
    expect(caller.heard(), 'the new total once').toEqual([]);
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([reviewTotal(124_000)]);
    await caller.hearOut();
    expect(await cashier.end()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([
      'Bread again. Two loaves now, two hundred rupees.',
      CHECKOUT_COMPLETED,
    ]);
  });

  it('[T11] a change approved after Ready: the outcome alone gives the new total', async () => {
    const { world, a } = await openTwoLanes();
    const { caller, cashier } = a;
    expect(await cashier.ready()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([reviewTotal(114_000)]);
    await caller.hearOut();
    await askAndSend(world, a, ONE_COFFEE);
    await caller.hearOut();
    expect(await cashier.approve()).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    await caller.hearEverythingOut();
    expect(caller.heard()).toEqual([REVIEW_WITHDRAWN, billNowShows('one packet', 90_000)]);
  });

  it('[T11] Ready with no updates, and End with a request open', async () => {
    const { world, b } = await openTwoLanes();
    b.cashier.stopHeartbeats();
    await world.pass(world.config.timing.staleAfterMs);
    expect(b.caller.heard()).toEqual([FEED_LOST]);
    await b.caller.hearOut();
    expect(await b.cashier.ready()).toEqual(APPLIED);
    expect(b.caller.heard()).toEqual([READY_TOTAL_STALE]);
    await b.cashier.startHeartbeats();
    await b.caller.hearEverythingOut();
    expect(b.caller.heard(), 'no total by itself once the lane is live again').toEqual([]);
    await askAndSend(world, b, ONE_FILTER_COFFEE);
    await b.caller.hearOut();
    expect((await b.cashier.end()).outcome).toBe('rejected');
    expect(b.caller.heard()).toEqual([endBlocked('filter coffee')]);
  });
});

describe('[T14] the sentences of a lane that goes away', () => {
  it('[T14] a reset, a checkout cancelled, and a change still unconfirmed at a reset', async () => {
    const { world, a, b } = await openTwoLanes();
    expect(await b.cashier.reset()).toEqual(APPLIED);
    expect(b.caller.heard()).toEqual([LANE_RESET]);
    const c = await openParty(world, NUMBER_C);
    expect(await c.cashier.end()).toEqual(APPLIED);
    expect(c.caller.heard()).toEqual([LANE_CANCELLED]);

    world.setCommitFault(a.cashier, { kind: 'lost' });
    await askAndSend(world, a, NO_BREAD);
    await a.caller.hearOut();
    expect(await a.cashier.approve()).toEqual(APPLIED);
    expect(await a.cashier.reset()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([unconfirmedAtLaneEnd('bread'), LANE_RESET]);
  });
});

describe('[T12] the sentences of the pause', () => {
  it('[T12] speech paused and on again', async () => {
    const { world, a } = await openTwoLanes();
    expect(await a.caller.press('*')).toEqual([SPEECH_PAUSED]);
    await a.caller.hearOut();
    expect(await a.caller.press('*')).toEqual([SPEECH_RESUMED]);
    await askFor(world, a, BREAD_PRICE);
  });
});
