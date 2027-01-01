/*
 * Whole staffed checkouts for the integration tests: cashiers on the real register socket, callers
 * on the real signed relay socket, one server and one fake clock.
 *
 *   const { world, a, b } = await openTwoLanes();
 *   const bystander = markLane(world, b);
 *   const card = await askAndSend(world, a, ONE_COFFEE);
 *   await a.caller.hearOut();
 *   expect(await a.cashier.approve(card)).toEqual(APPLIED);
 *   await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
 *   expectUntouched(bystander, a);
 *
 * - Nothing has to be closed or registered: `openWorld`, which `openTwoLanes` calls, has the worlds
 *   of the test checked and closed when the test is over.
 * - Time moves only in `world.pass`, `caller.hearOut` and the steps built on them, and every cashier
 *   keeps sending heartbeats meanwhile, unless the test stops or disconnects that cashier.
 * - `press`, `say`, `interrupt` and `heard` give every line since the last of them. Compare the whole
 *   list: a line that none of them gave fails the test at its end.
 * - What a call reads of its bill by itself is given by `read` alone, and `openParty` has it heard out
 *   to the total. It may be left unasked, but a line of it between a question and its yes fails the
 *   test.
 * - A call the server ends stays open while its closing lines play, and what the caller does then
 *   reaches the server. `hearOut` hears them to the end and closes it; on a closed call `press`,
 *   `say`, `sayUnfinished` and `interrupt` throw, so "no answer" never means "never sent".
 * - A cashier's methods send the command, wait for its answer and settle. Use `post` with `commands`
 *   for two commands at once, a repeated action, or an answer that a delay fault holds back.
 * - A stale version or a foreign value is an old card given to a method, or any command at all given
 *   to `act` or `post`.
 */
export { ITEMS, type DemoItem } from '../../../e2e/register/demo-data.js';
export {
  BRISK_WORD_MS,
  callSidFor,
  playingMs,
  type Caller,
  type HangUp,
  type RelayAttempt,
  type RelayCredentials,
} from './caller.js';
export {
  isOpenCard,
  requestLane,
  type Cashier,
  type PostedAction,
  type ReceivedFrame,
  type RegisterClose,
  type RegisterCommand,
  type RegisterTab,
  type RegisterWrite,
} from './cashier.js';
export {
  endStaffedTest,
  expectCleanServerLog,
  expectEveryLineObserved,
  expectEveryQuestionAnswered,
  expectFramesInOrder,
  expectNoAccidentalStaleness,
  expectNoProductTextBeforeLink,
  expectNoReadingInAQuestion,
  expectNothingCrossed,
  expectRegistersApart,
  expectUntouched,
  markLane,
  openWorld,
  type LaneMark,
} from './checks.js';
export type { EventTap } from './event-tap.js';
export {
  aboutItem,
  inventedItemAnswer,
  malformedAnswer,
  plainAnswer,
  unreachableAnswer,
  type ModelAnswer,
} from './model.js';
export {
  BREAD_PRICE,
  NO_BREAD,
  ONE_COFFEE,
  ONE_FILTER_COFFEE,
  RICE_DISCOUNT,
  askAndSend,
  askFor,
  expectOutcomeOnce,
  hearBillOut,
  hearUntilSilent,
  openParty,
  openTwoLanes,
  type SpokenRequest,
  type TwoLanes,
  type TwoLanesOptions,
} from './steps.js';
export * from './words.js';
export {
  APPLIED,
  BILL_B,
  NUMBER_A,
  NUMBER_B,
  NUMBER_C,
  TOTAL_A,
  TOTAL_B,
  type AppKind,
  type CookieAttempt,
  type OpeningBill,
  type Party,
  type World,
  type WorldOptions,
} from './world.js';
