/*
 * Whole solo calls for the integration tests: callers on the real signed relay socket, the server's
 * own solo demos and simulated cashier, and one fake clock.
 *
 *   const shop = await openShop();
 *   const caller = await startDemo(shop, NUMBER_A);
 *   await sendInDemo(shop, caller, ONE_COFFEE);
 *   expect(await pressUntilSilent(shop.world, caller, '9')).toEqual([...]);
 *
 * - A demo begins with an empty bill, and its simulated cashier scans the items one by one while the
 *   caller is quiet. The call reads each by itself, and then the total: `Caller.read` gives those
 *   lines, and no other method does. `startDemo` gives a caller whose bill is scanned and read to the
 *   end; a test that begins the demo by itself lets that time pass with `untilScanned`.
 * - The callers, the model and the clock are those of tests/integration/staffed/helpers: the time
 *   moves only when a test moves it, and a line finishes playing only when it is heard out.
 * - Nothing has to be closed: `openShop` has the shop checked and closed when the test is over. A
 *   line that no check looked at, a word or key in the log, a line that claims a payment and a
 *   declined request each fail the test at its end.
 * - What stands behind a call is seen in `shop.demoOf(caller)`: its bill, what its simulated cashier
 *   asked of the register, and every status of its requests.
 */
export { ITEMS } from '../../../e2e/register/demo-data.js';
export { BRISK_WORD_MS, playingMs, type Caller } from '../../staffed/helpers/caller.js';
export { aboutItem, plainAnswer, unreachableAnswer } from '../../staffed/helpers/model.js';
export {
  BREAD_PRICE,
  NO_BREAD,
  ONE_COFFEE,
  RICE_DISCOUNT,
  type SpokenRequest,
} from '../../staffed/helpers/steps.js';
export * from '../../staffed/helpers/words.js';
export { NUMBER_A, NUMBER_B, NUMBER_C, type World } from '../../staffed/helpers/world.js';
export type { WatchedDemo } from './app.js';
export {
  STEP_MS,
  expectClosingWords,
  expectNoEnd,
  expectQuietEnd,
  pressForReview,
} from './quiet.js';
export { openRealShop, openShop, type Shop } from './shop.js';
export {
  FIVE_COFFEES,
  HOW_MANY_COFFEES,
  SAMPLE,
  SCANNED,
  TEA_DISCOUNT,
  askAboutCoffee,
  askInDemo,
  expectDemoStarted,
  expectOnlyScanned,
  expectTotal,
  hearWithdrawOffer,
  pressUntilSilent,
  scriptCoffeeQuestion,
  sendInDemo,
  startDemo,
  untilOfferRead,
  untilReviewTotal,
  untilScanned,
  untilSilent,
} from './steps.js';
export {
  ASK_ANOTHER,
  ASK_ANOTHER_PAUSED,
  DEMO_READ,
  FIVE_PACKETS,
  KEPT_OPEN,
  NOTHING_WAITING,
  RECEIVED,
  RECEIVED_ALONE,
  REVIEW_TOTAL_WAITS,
  REVIEW_TOTAL_WAITS_FOR_SPEECH,
  SCANS_FIRST,
  TEA_REVIEWED,
  TWO_COFFEES,
  amountsIn,
} from './words.js';
