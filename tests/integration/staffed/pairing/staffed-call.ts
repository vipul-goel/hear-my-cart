import {
  CallHandleSchema,
  LaneLabelSchema,
  SkuSchema,
  type CallHandle,
  type CommandResult,
  type LaneLabel,
  type PairingOfferId,
} from '@hear-my-cart/contracts';
import { isPaise, type Paise } from '@hear-my-cart/domain/money';
import { REDACTED, TRUNCATED, WITHHELD_LINE } from '@hear-my-cart/server/logging';
import { registerServicesOf } from '@hear-my-cart/server/register';
import type {
  CallMessage,
  CashierAction,
  LaneMessage,
  RegisterServices,
} from '@hear-my-cart/server/services';
import { amountInWords } from '@hear-my-cart/server/voice/templates';
import { expect, vi } from 'vitest';

import {
  apartFromTheReading,
  type SaidApart,
} from '../../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import type { TestApp } from '../../../support/harness.js';
import {
  waitToSpeakMs,
  type MockRelayCaller,
  type RelayCall,
} from '../../../support/mock-relay-caller/index.js';
import {
  LOCAL_VALUES,
  callerFor,
  expectCleanLog,
  linesWith,
  localVoiceEnv,
  voiceTestApp,
} from '../../voice/voice-call.js';

/*
 * Whole staffed calls through the real app (docs/FEATURES.md F01 and section 8 "Pairing codes";
 * docs/TEST_PLAN.md T01): mock relay callers dial the app as a phone would, while a scripted
 * cashier works the register's own services, as the register socket would: it opens lanes, loads
 * and scans baskets, issues codes and accepts or rejects the pending caller. Every lane's register
 * is watched through the bus, so a test sees everything delivered to it.
 */

/* ------------------------------------------------------------------------------------------ *
 * The words of the call
 * ------------------------------------------------------------------------------------------ */

/*
 * Every line a test expects is written out by hand, never taken from the server, so that a changed
 * line fails.
 */

/** The choices of the welcome menu; they also follow the reason a pairing led back to it. */
export const WELCOME_CHOICES =
  'To try the demo, say demo. If you have a code from the cashier, say code.';
/** The first line of every call. */
export const WELCOME =
  'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
  'Please do not say personal or payment details on this call. ' +
  'To try the demo, say demo. If you have a code from the cashier, say code.';

/** The name of the demo store, as the readback says it. */
export const STORE = 'Hear My Cart Demo Store';

/* The staffed path before the link. */
export const CODE_PROMPT = 'Please say the six-digit code from the cashier.';
/** The prompt from the second failure of a code entry on: it also offers typing. */
export const CODE_PROMPT_OR_TYPE =
  'Please say the six-digit code from the cashier, or type it on the keypad.';
export const CODE_NOT_ACCEPTED = `That code was not accepted. ${CODE_PROMPT}`;
export const CODE_NOT_ACCEPTED_OR_TYPE = `That code was not accepted. ${CODE_PROMPT_OR_TYPE}`;
export const PAIRING_UNAVAILABLE = 'Pairing is not available on this call.';
export const CODE_ATTEMPTS_USED = `That code was not accepted. ${PAIRING_UNAVAILABLE}`;
export const TOO_MANY_CODES = 'Too many codes have been tried. Please try again later.';
export const WAITING_FOR_CASHIER = 'Waiting for the cashier to accept.';
export const NOT_CONNECTED = 'Not connected. Ask the cashier for a new code to try again.';
export const PAIRING_NOT_COMPLETED =
  'Pairing did not complete. Ask the cashier for a new code to try again.';
/** Speech in the code entry that holds no code: the first time, and from the second failure on. */
export const SPEECH_IN_CODE_ENTRY = `I did not catch that. ${CODE_PROMPT}`;
export const SPEECH_IN_CODE_ENTRY_OR_TYPE = `I did not catch that. ${CODE_PROMPT_OR_TYPE}`;

/** The store and lane read back after a correct code of this lane, and after speech there that is no answer. */
export function readbackOf(lane: WatchedLane): string {
  return `That is ${lane.lane} at ${STORE}. Shall I connect you?`;
}

/** The line when the cashier accepts the pending caller. The bill is read by itself after it. */
export const CONNECTED = 'Connected.';

/** The fixed prompt for speech at the welcome that chooses nothing. */
export const SPEECH_AT_WELCOME =
  'Please say demo to try the demo, or code if you have a code from the cashier.';

/* ------------------------------------------------------------------------------------------ *
 * The documented limits
 * ------------------------------------------------------------------------------------------ */

/** A code is valid for 90 seconds from Issue code; fixed, not configuration (docs/FEATURES.md). */
export const CODE_VALIDITY_MS = 90_000;
/** A call has three attempts at a code (docs/FEATURES.md, section 8). */
export const ATTEMPTS_PER_CALL = 3;
/**
 * The cashier's acceptance time by default: 30 seconds from the shopper's 1, configurable
 * (docs/FEATURES.md, timers; docs/EDGE_CASES.md EC-PAIR-15).
 */
export const DEFAULT_ACCEPTANCE_MS = 30_000;
/**
 * The per-caller limit by default: 5 code entries per caller in 10 minutes, configurable
 * (docs/FEATURES.md, section 8; docs/EDGE_CASES.md EC-PAIR-26; docs/TEST_PLAN.md T01).
 */
export const DEFAULT_ENTRIES_PER_CALLER = 5;
export const DEFAULT_ENTRY_WINDOW_MS = 600_000;

/* ------------------------------------------------------------------------------------------ *
 * The world: the real app, its register's services and the lanes and calls of a test
 * ------------------------------------------------------------------------------------------ */

/** A lane opened through the register's services, with everything delivered to its register. */
export interface WatchedLane {
  readonly lane: LaneLabel;
  /** The digits of the label, which no log line may hold. */
  readonly digits: string;
  readonly messages: LaneMessage[];
}

/** One phone call through the real app. */
export interface StaffedCall {
  /** The number in the From and Caller fields of the incoming-call webhook. */
  readonly number: string;
  readonly callSid: string;
  readonly caller: MockRelayCaller;
  readonly call: RelayCall;
  /** The handle the app gave the call, as its log names it. */
  readonly handle: CallHandle;
  readonly relayToken: string;
  /** Everything the bus delivered for the call from the moment it was dialled, in order. */
  readonly delivered: CallMessage[];
  /** Every line of the call, what it read of its bill by itself (F03) apart from the others. */
  readonly lines: () => SaidApart;
  /**
   * How many of the call's lines, without what it read by itself, and of its bus deliveries, the test
   * has observed so far. `heard` and `newDeliveries` return everything after these and move them, so
   * no line or delivery falls between two observations.
   */
  readonly cursor: { lines: number; delivered: number };
}

export interface StaffedWorld {
  readonly testApp: TestApp;
  readonly services: RegisterServices;
  readonly lanes: WatchedLane[];
  readonly calls: StaffedCall[];
  /** Every code the register issued in the test. */
  readonly codes: string[];
}

export const APPLIED: CommandResult = { outcome: 'applied' };

/** The real app in local mode with the full conversation, and the register's services it shares. */
export async function createStaffedWorld(): Promise<StaffedWorld> {
  const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
  expect(testApp.config.voiceFlow).toBe('full');
  return {
    testApp,
    services: registerServicesOf(testApp.app.fastify),
    lanes: [],
    calls: [],
    codes: [],
  };
}

/** Opens a lane through the services, watching everything delivered to its register. */
export function openLane(world: StaffedWorld, label: string): WatchedLane {
  const lane = LaneLabelSchema.parse(label);
  const digits = label.replace(/\D/g, '');
  expect(digits.length).toBeGreaterThan(3);
  const messages: LaneMessage[] = [];
  world.services.bus.subscribeLane(lane, (message) => {
    messages.push(message);
  });
  world.services.openLane(lane);
  const watched: WatchedLane = { lane, digits, messages };
  world.lanes.push(watched);
  return watched;
}

function snapshotOf(world: StaffedWorld, lane: WatchedLane) {
  const snapshot = world.services.store.current(lane.lane);
  if (snapshot === null) throw new Error('expected an open lane');
  return snapshot;
}

/** The lane's basket as the register holds it now. */
export function basketOf(world: StaffedWorld, lane: WatchedLane) {
  return snapshotOf(world, lane).basket;
}

/** A cashier action without its generation: each action of the union keeps its own fields. */
export type LaneAction = CashierAction extends infer A
  ? A extends CashierAction
    ? Omit<A, 'generation'>
    : never
  : never;

/** A cashier action on the lane's current generation, through the register's cashier adapter. */
export function act(
  world: StaffedWorld,
  lane: WatchedLane,
  action: LaneAction,
): Promise<CommandResult> {
  const { generation } = basketOf(world, lane);
  return world.services.cashier.act({ kind: 'lane', lane: lane.lane }, {
    ...action,
    generation,
  } as CashierAction);
}

export async function loadSample(world: StaffedWorld, lane: WatchedLane): Promise<void> {
  expect(await act(world, lane, { type: 'LoadSample' })).toEqual(APPLIED);
}

export async function scan(world: StaffedWorld, lane: WatchedLane, sku: string): Promise<void> {
  expect(await act(world, lane, { type: 'Scan', sku: SkuSchema.parse(sku) })).toEqual(APPLIED);
}

/** The cashier's Issue code: applied, and the code the lane's register now shows. */
export async function issueCode(world: StaffedWorld, lane: WatchedLane): Promise<string> {
  expect(await act(world, lane, { type: 'IssueCode' })).toEqual(APPLIED);
  const state = world.services.pairing.laneView(lane.lane)?.state;
  expect(state?.status).toBe('issued');
  const code = state?.code;
  if (typeof code !== 'string') throw new Error('expected an issued code');
  expect(code).toMatch(/^\d{6}$/);
  world.codes.push(code);
  return code;
}

/** The lane's pairing status and void reason, as its register shows them. */
export function pairingOf(world: StaffedWorld, lane: WatchedLane) {
  const state = world.services.pairing.laneView(lane.lane)?.state;
  return { status: state?.status, voidReason: state?.voidReason ?? null };
}

/** The pending caller's offer on the lane's register, or null. */
export function offerOf(world: StaffedWorld, lane: WatchedLane) {
  return world.services.pairing.laneView(lane.lane)?.offer ?? null;
}

/** Every pending-caller offer delivered to the lane's register. */
export function offersDelivered(lane: WatchedLane): PairingOfferId[] {
  return lane.messages.flatMap((message) =>
    message.kind === 'pairing' && message.screen.kind === 'offer' ? [message.screen.offerId] : [],
  );
}

/** The last pairing screen delivered to the lane's register: what it shows about pairing now. */
export function lastScreen(lane: WatchedLane) {
  const screens = lane.messages.flatMap((message) =>
    message.kind === 'pairing' ? [message.screen] : [],
  );
  return screens.at(-1) ?? null;
}

/** Every code delivered to the lane's register. */
export function codesDelivered(lane: WatchedLane): string[] {
  return lane.messages.flatMap((message) =>
    message.kind === 'pairing' && message.screen.kind === 'state' && message.screen.code !== null
      ? [message.screen.code]
      : [],
  );
}

/** The cashier accepts the pending caller the lane's register shows. */
export function accept(world: StaffedWorld, lane: WatchedLane): Promise<CommandResult> {
  const offer = offerOf(world, lane);
  if (offer === null) throw new Error('expected a pending caller on the lane');
  return act(world, lane, { type: 'AcceptPair', offerId: offer.offerId });
}

/** The cashier rejects the pending caller the lane's register shows. */
export function reject(world: StaffedWorld, lane: WatchedLane): Promise<CommandResult> {
  const offer = offerOf(world, lane);
  if (offer === null) throw new Error('expected a pending caller on the lane');
  return act(world, lane, { type: 'RejectPair', offerId: offer.offerId });
}

/** A well-formed call identifier with digits in it, distinct for each index below 16. */
function callSidFor(index: number): string {
  const hex = '0123456789abcdef';
  const turn = index % hex.length;
  return 'CA' + (hex.slice(turn) + hex.slice(0, turn)).repeat(2);
}

/**
 * A call from `number`, dialled as the platform would (the number in From and in Caller), connected,
 * and past the welcome, which it heard alone; its cursor stands after the welcome. From then on
 * everything the bus delivers for the call is recorded as well.
 */
export async function dial(world: StaffedWorld, number: string): Promise<StaffedCall> {
  const { testApp } = world;
  const callSid = callSidFor(world.calls.length);
  const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid });
  const connectedBefore = connectedHandles(testApp).length;
  const answer = await caller.dial({ fields: { From: number, Caller: number } });
  expect(answer.status).toBe(200);
  const relayToken = answer.twiml?.relayToken;
  if (typeof relayToken !== 'string') throw new Error('expected a relay token');
  const call = await caller.connect({ closeOnEnd: false });
  await settle(world, [call]);
  expect(call.utterances()).toEqual([WELCOME]);
  const handles = connectedHandles(testApp);
  expect(handles).toHaveLength(connectedBefore + 1);
  const handle = CallHandleSchema.parse(handles.at(-1));
  const delivered: CallMessage[] = [];
  world.services.bus.subscribeCall(handle, (message) => {
    delivered.push(message);
  });
  const staffed: StaffedCall = {
    number,
    callSid,
    caller,
    call,
    handle,
    relayToken,
    delivered,
    lines: () => apartFromTheReading(testApp.capture.records(), handle, call.utterances()),
    cursor: { lines: 1, delivered: 0 },
  };
  world.calls.push(staffed);
  return staffed;
}

function connectedHandles(testApp: TestApp): unknown[] {
  return testApp.capture
    .records()
    .filter((record) => record.msg === 'relay call connected')
    .map((record) => record.call);
}

/** The calls of the world whose sockets are still open. */
function openCalls(world: StaffedWorld): RelayCall[] {
  return world.calls.map((staffed) => staffed.call).filter((call) => call.closeInfo() === null);
}

/**
 * Waits until the server has handled everything the calls sent, lets due timers run, moves the
 * fake clock on by `ms`, and waits until everything the server sent each call has arrived.
 */
export async function settle(
  world: StaffedWorld,
  calls: readonly RelayCall[] = openCalls(world),
  ms = 0,
): Promise<void> {
  for (const call of calls) await call.sync();
  await world.testApp.scheduler.advanceByAsync(0);
  if (ms > 0) await world.testApp.scheduler.advanceByAsync(ms);
  for (const call of calls) await call.sync();
  await world.testApp.scheduler.advanceByAsync(0);
  for (const call of calls) await call.sync();
}

/** Moves the fake clock on by `ms` with every open call settled before and after. */
export function advance(world: StaffedWorld, ms: number): Promise<void> {
  return settle(world, openCalls(world), ms);
}

/**
 * Every line the call heard since the test last observed its lines, which it now has: the
 * cursor moves to the end. What the call read of its bill by itself is left out, and it fails when a
 * line of that stood between a question and its yes.
 */
export function heard(staffed: StaffedCall): string[] {
  const lines = staffed.lines().said.slice(staffed.cursor.lines);
  staffed.cursor.lines += lines.length;
  return lines;
}

/**
 * Everything the bus delivered for the call since the test last observed its deliveries, which it
 * now has: the cursor moves to the end.
 */
export function newDeliveries(staffed: StaffedCall): CallMessage[] {
  const messages = staffed.delivered.slice(staffed.cursor.delivered);
  staffed.cursor.delivered += messages.length;
  return messages;
}

/** Every line the call heard after the welcome, whatever the cursor; it does not move. */
export function linesAfterWelcome(staffed: StaffedCall): string[] {
  return staffed.call.utterances().slice(1);
}

/**
 * The call presses keys; once all calls have settled, resolves with every line the call heard
 * since the test last observed its lines (`heard`).
 */
export async function press(
  world: StaffedWorld,
  staffed: StaffedCall,
  keys: string,
): Promise<string[]> {
  staffed.call.press(keys);
  await settle(world);
  return heard(staffed);
}

/**
 * The caller speaks; once all calls have settled, resolves with every line the call heard since
 * the test last observed its lines (`heard`). Before the link the words come at once. After it they
 * come as on a phone, because the call uses only words that it can tell began after the link: once
 * so much time has passed that the words come late enough, the platform reports that the caller began
 * to speak, the time it takes to speak passes, and the words come after it.
 */
export async function say(
  world: StaffedWorld,
  staffed: StaffedCall,
  text: string,
): Promise<string[]> {
  if (staffed.call.utterances().includes(CONNECTED)) {
    await advance(world, waitToSpeakMs(text));
    await staffed.call.speak(text, { pass: (ms) => advance(world, ms) });
  } else {
    staffed.call.say(text);
  }
  await settle(world);
  return heard(staffed);
}

/**
 * The caller hangs up; resolves once the relay and the register's services have each torn the
 * call down.
 */
export async function hangUp(world: StaffedWorld, staffed: StaffedCall): Promise<void> {
  const { testApp } = world;
  const relayEnds = linesWith(testApp.capture, 'relay call ended');
  const teardowns = linesWith(testApp.capture, 'call torn down');
  staffed.call.hangUp();
  await staffed.call.closed;
  await vi.waitFor(async () => {
    await testApp.scheduler.advanceByAsync(0);
    expect(linesWith(testApp.capture, 'relay call ended')).toBe(relayEnds + 1);
    expect(linesWith(testApp.capture, 'call torn down')).toBe(teardowns + 1);
  });
}

/** The basket generation the call is linked to, as the pairing service holds it, or null. */
export function linkOf(world: StaffedWorld, staffed: StaffedCall) {
  return world.services.pairing.linkOf(staffed.handle);
}

/** The call's pairing, as the pairing service holds it. */
export function callPairingOf(world: StaffedWorld, staffed: StaffedCall) {
  return world.services.pairing.callPairing(staffed.handle);
}

/** A code of six digits that is not `code`: its last digit moved on by `step` (1 to 9). */
export function otherCode(code: string, step = 1): string {
  const last = Number(code.at(-1));
  return code.slice(0, -1) + String((last + step) % 10);
}

/* ------------------------------------------------------------------------------------------ *
 * What a call may say before the link
 * ------------------------------------------------------------------------------------------ */

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Words of a basket, any of which on a line is product text. */
const BASKET_WORDS =
  /₹|\b(?:rupees?|paise|paisa|total|totals|price|prices|discount|discounts|quantity|quantities|items?)\b/i;

/** Every amount the catalog or a lane's basket holds now, in paise. */
function amountsOf(world: StaffedWorld): Paise[] {
  const { catalog } = world.services;
  const amounts: number[] = [
    ...catalog.items.map((item) => item.unitPricePaise),
    ...catalog.offers.map((offer) => offer.discountPaise),
  ];
  for (const lane of world.lanes) {
    const basket = basketOf(world, lane);
    amounts.push(basket.totalPaise);
    for (const line of basket.lines) amounts.push(line.extendedNetPaise, line.unitPricePaise);
  }
  return amounts.filter((amount): amount is Paise => isPaise(amount) && amount > 0);
}

/** The words of every item of the catalog: names, spoken names and units, and the offers' names. */
function itemPatterns(world: StaffedWorld): RegExp[] {
  const words = new Set<string>();
  for (const item of world.services.catalog.items) {
    for (const text of [item.name, item.spokenName]) {
      for (const word of text.toLowerCase().split(/\s+/)) if (word.length >= 3) words.add(word);
    }
    words.add(item.unit.toLowerCase());
    words.add(item.unitPlural.toLowerCase());
  }
  const patterns = [...words].map((word) => new RegExp(`\\b${escapeRegex(word)}(?:s|es)?\\b`, 'i'));
  for (const offer of world.services.catalog.offers) {
    patterns.push(new RegExp(`\\b${escapeRegex(offer.spokenName)}\\b`, 'i'));
  }
  return patterns;
}

/**
 * Fails when any line holds product text: an item word, a word of a basket (an amount, a total, a
 * price, a discount, a quantity), an amount of the catalog or of a basket in words, or a number other
 * than a single key or the digits of a lane label.
 */
export function expectNoProductText(world: StaffedWorld, lines: readonly string[]): void {
  const items = itemPatterns(world);
  const amountWords = amountsOf(world).map((amount) =>
    amountInWords(amount).replace(/ (?:rupees?|paisa|paise)$/, ''),
  );
  const labelDigits = world.lanes.map((lane) => lane.digits);
  for (const line of lines) {
    for (const pattern of items) expect(line, `an item word in ${line}`).not.toMatch(pattern);
    expect(line, `a word of a basket in ${line}`).not.toMatch(BASKET_WORDS);
    for (const words of amountWords) {
      expect(line.toLowerCase(), `an amount in ${line}`).not.toContain(words);
    }
    for (const run of line.match(/\d+(?:[,.]\d+)*/g) ?? []) {
      expect(run.length === 1 || labelDigits.includes(run), `a number in ${line}`).toBe(true);
    }
  }
}

/** Every line the call heard before "Connected.", or every line when it never connected. */
export function linesBeforeLink(staffed: StaffedCall): string[] {
  const lines = staffed.call.utterances();
  const linked = lines.indexOf(CONNECTED);
  return linked < 0 ? [...lines] : lines.slice(0, linked);
}

/**
 * Fails when the lines reveal anything after a refused code or a pairing that did not complete:
 * product text, the store's name, a lane, the digits of a lane label, or the connected line.
 */
export function expectRevealsNothing(world: StaffedWorld, lines: readonly string[]): void {
  expect(lines.length).toBeGreaterThan(0);
  expectNoProductText(world, lines);
  for (const line of lines) {
    expect(line, `the store in ${line}`).not.toContain(STORE);
    expect(line, `a lane in ${line}`).not.toMatch(/\blanes?\b/i);
    expect(line, `the connected line in ${line}`).not.toMatch(/^connected\b/i);
    for (const lane of world.lanes) {
      expect(line, `a lane label in ${line}`).not.toContain(lane.digits);
    }
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Logs
 * ------------------------------------------------------------------------------------------ */

/**
 * True when the value is decimal digits alone, such as a code, the digits of a lane label or a
 * number without its plus sign. Such a value may turn up by chance inside a number that changes
 * from run to run (the logger's time, an expiry time, a sequence number), so it is looked for only
 * where such numbers are not.
 */
export function isDigitsOnly(value: string): boolean {
  return /^\d+$/.test(value);
}

/**
 * Every string inside the value at any depth: the value itself when it is a string, the strings of
 * an array's items and of an object's field values. Field names and numbers are left out.
 */
export function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return (value as unknown[]).flatMap((item) => stringsIn(item));
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).flatMap((item) => stringsIn(item));
  }
  return [];
}

/**
 * The forms of a number that must never appear: as written, its digits without the plus sign, its
 * digits without the country code, and its last seven digits.
 */
function formsOf(number: string): string[] {
  const digits = number.slice(1);
  return [number, digits, digits.slice(1), digits.slice(-7)];
}

/**
 * The shortest part of a caller key the checks look for. The key is 64 letters from a to p. The
 * test servers have a fixed session secret, so a number has the same key in every run. A part of it
 * could equal other text by coincidence:
 * - a fixed word with eight such letters in a row, as in "incoming", "cancelled" and "abandoned":
 *   one chance in 16^8 for each of the key's 57 stretches when a number is chosen. Such a match
 *   would fail in every run, and another test number answers it;
 * - eight letters of an identifier, from a to z: one chance in 26^8 for each stretch. The servers
 *   draw them from a seeded source, so they change only with the seed or the order of the draws.
 */
export const KEY_PART_LENGTH = 8;

/**
 * What a check looks for to find a caller key or a part of it: the whole key, then every stretch of
 * KEY_PART_LENGTH characters, wherever it lies. Any longer part holds such a stretch; a shorter one
 * is not found.
 */
export function keyFormsOf(key: string): string[] {
  expect(key).toMatch(/^[a-p]{64}$/);
  const starts = key.length - KEY_PART_LENGTH + 1;
  return [
    key,
    ...Array.from({ length: starts }, (_, start) => key.slice(start, start + KEY_PART_LENGTH)),
  ];
}

/**
 * The checks every test ends with:
 * - every line each call heard was observed by the test (`heard`), so none escaped an exact check,
 *   but for what a call read of its bill by itself, of which no line stood between a question and its
 *   yes;
 * - no line any call heard before "Connected." holds product text;
 * - no caller speech reached the intent provider (no log line with the message `intent proposal`);
 * - the log holds no caller number in any form, no caller key or part of one (`keyFormsOf`),
 *   no code, no digits of a lane label, no call identifier, relay token, account or signing secret,
 *   none of `spoken`, and no line the logger withheld, cut or redacted, which would hide a value
 *   from these checks.
 * A value of digits alone is looked for in every line without the logger's time, which changes from
 * run to run and could hold it by chance; every other numeric field stays in that text. Every other
 * value is looked for in the whole log.
 * The strict keypad check of the log runs after each test as well.
 */
export function expectCleanCalls(world: StaffedWorld, spoken: readonly string[] = []): void {
  for (const staffed of world.calls) {
    expect(heard(staffed), 'lines no exact check observed').toEqual([]);
    expectNoProductText(world, linesBeforeLink(staffed));
  }
  const { capture } = world.testApp;
  expect(linesWith(capture, 'intent proposal')).toBe(0);
  const forbidden = [
    ...world.calls.flatMap((staffed) => [
      ...formsOf(staffed.number),
      ...keyFormsOf(world.services.pairing.callerKey(staffed.number)),
      staffed.callSid,
      staffed.relayToken,
    ]),
    ...world.codes,
    ...world.lanes.map((lane) => lane.digits),
    ...spoken,
    LOCAL_VALUES.accountSid,
    LOCAL_VALUES.signingSecret,
  ];
  expectCleanLog(capture, forbidden);
  expect(capture.lines.length).toBeGreaterThan(0);
  for (const line of capture.lines) {
    expect(line).not.toBe(WITHHELD_LINE);
    expect(line).not.toContain(REDACTED);
    expect(line).not.toContain(TRUNCATED);
  }
}
