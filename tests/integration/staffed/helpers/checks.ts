import { REDACTED, TRUNCATED, WITHHELD_LINE } from '@hear-my-cart/server/logging';
import { expect, onTestFinished } from 'vitest';

import { linesOfTheReading } from '../../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import { CATALOG, SAMPLE_ITEMS } from '../../../e2e/register/demo-data.js';
import { LOCAL_VALUES, describeLine, expectCleanLog } from '../../voice/voice-call.js';
import { isDigitsOnly, keyFormsOf, stringsIn } from '../pairing/staffed-call.js';
import { SPOKEN_SO_FAR, type Caller } from './caller.js';
import type { Cashier } from './cashier.js';
import { CONNECTED, inWords } from './words.js';
import { startWorld, takeWorlds, type Party, type World, type WorldOptions } from './world.js';

/*
 * What must hold at the end of every staffed test, and the checks that one lane knows nothing of
 * another. `openWorld` has the end checks run by itself. Each check is exported so that a test can
 * show that it fails when it should.
 */

/* ------------------------------------------------------------------------------------------ *
 * The end of a test
 * ------------------------------------------------------------------------------------------ */

/** Starts a server for this test. When the test is over, its worlds are checked and closed. */
export async function openWorld(options: WorldOptions = {}): Promise<World> {
  onTestFinished(({ task }) => endStaffedTest({ failed: task.result?.state === 'fail' }));
  return startWorld(options);
}

/**
 * Closes every world of the test and runs every end check on each. `openWorld` has it run after the
 * test, so a test calls it only to show that a check fails. After a failed test it only closes.
 */
export async function endStaffedTest({ failed = false } = {}): Promise<void> {
  const ended = takeWorlds();
  const problems: unknown[] = [];
  for (const world of ended) {
    try {
      await world.close();
    } catch (error) {
      problems.push(error);
    }
  }
  if (failed) return;
  for (const world of ended) {
    for (const check of END_CHECKS) {
      try {
        check(world);
      } catch (error) {
        problems.push(error);
      }
    }
  }
  if (problems.length === 1) throw problems[0];
  if (problems.length > 1) {
    const said = problems.map((error) => (error instanceof Error ? error.message : 'a failure'));
    throw new AggregateError(problems, `The end of the test found:\n${said.join('\n')}`);
  }
}

/**
 * Every line each call said was given to the test by `heard`, `press`, `say` or `interrupt`, but for
 * what the call read of its bill by itself.
 */
export function expectEveryLineObserved(world: World): void {
  const missed = world
    .callers()
    .flatMap((caller, index) =>
      caller.unobserved().map((line) => `call ${String(index + 1)}: "${line}"`),
    );
  failOn(missed, 'Lines of a call that no check observed');
}

/** No call read anything of its bill by itself between a question and its yes (T06, F03). */
export function expectNoReadingInAQuestion(world: World): void {
  const records = world.capture.records();
  for (const { handle } of world.callers()) linesOfTheReading(records, handle);
}

/** Fails with every finding in the message, so that none is lost when several checks fail. */
function failOn(findings: readonly string[], heading: string): void {
  if (findings.length > 0) throw new Error(`${heading}:\n${findings.join('\n')}`);
}

/** Every register frame parsed, every delta chained, and every screen showed what its lane held. */
export function expectFramesInOrder(world: World): void {
  const problems = world
    .cashiers()
    .flatMap((cashier) => cashier.tabs().flatMap((tab) => tab.violations()));
  failOn([...problems, ...world.screenProblems()], 'Wrong on a register');
}

/** No lane went out of date while its cashier was sending heartbeats. */
export function expectNoAccidentalStaleness(world: World): void {
  const lapses = world.cashiers().flatMap((cashier) => cashier.lapses());
  failOn(lapses, 'Out of date by accident');
}

/** Every question that reached the language model had a scripted answer. */
export function expectEveryQuestionAnswered(world: World): void {
  failOn(world.model.unanswered(), 'Questions to the model without a usable script');
}

/** What the register of a lane alone may show: its label, its baskets, cards, codes and offers. */
function ownedByLane(cashier: Cashier): string[] {
  const frames = cashier.tabs().flatMap((tab) => tab.received().map(({ frame }) => frame));
  return [
    cashier.lane,
    ...frames.flatMap((frame) => {
      switch (frame.type) {
        case 'Snapshot':
          return [frame.basket.id];
        case 'Card':
        case 'CardUpdate':
          return [frame.card.requestId];
        case 'PairingState':
          return frame.code === null ? [] : [frame.code];
        case 'PairingOffer':
          return [frame.offerId];
        default:
          return [];
      }
    }),
  ];
}

/** What names a call or its caller, which no register may show. */
function ownedByCall(world: World, caller: Caller): string[] {
  return [
    caller.handle,
    caller.callSid,
    caller.relayToken,
    ...formsOf(caller.number),
    ...keyFormsOf(world.services.pairing.callerKey(caller.number)),
  ];
}

/** Every string a lane's register was sent, without the store's catalog, which every lane has. */
function shownOn(cashier: Cashier): string[] {
  return cashier
    .tabs()
    .flatMap((tab) => tab.received())
    .flatMap(({ frame }) =>
      stringsIn(frame.type === 'Snapshot' ? { ...frame, catalog: [] } : frame),
    );
}

/** True when the text holds the value: digits alone only as a whole number, not inside another. */
function holds(text: string, value: string): boolean {
  if (!isDigitsOnly(value)) return text.includes(value);
  return new RegExp(`(?<![0-9A-Za-z])${value}(?![0-9A-Za-z])`).test(text);
}

/** The finding when any of the values is in the texts. It counts them: none is printed. */
function found(values: readonly string[], texts: readonly string[], what: string): string[] {
  const held = [...new Set(values)].filter((value) => texts.some((text) => holds(text, value)));
  return held.length === 0 ? [] : [`${what}: ${String(held.length)}`];
}

/** No register was sent a label, basket, card, code or offer of another lane, nor any caller. */
export function expectRegistersApart(world: World): void {
  const callers = world.callers().flatMap((caller) => ownedByCall(world, caller));
  const findings: string[] = [];
  for (const cashier of world.cashiers()) {
    const texts = shownOn(cashier);
    findings.push(...found(callers, texts, `names of callers on the register of ${cashier.lane}`));
    for (const other of world.cashiers()) {
      if (other === cashier) continue;
      const what = `things of ${other.lane} on the register of ${cashier.lane}`;
      findings.push(...found(ownedByLane(other), texts, what));
    }
  }
  failOn(findings, 'Registers that are not apart');
}

/** Words of a bill, any of which on a line before the link is product text. */
const BILL_WORDS =
  /₹|\b(?:rupees?|paise|paisa|totals?|prices?|discounts?|quantity|quantities|items?)\b/i;

/** The digits in the label of every lane one of whose codes this caller entered. */
function lanesEntered(world: World, caller: Caller): string[] {
  return world
    .cashiers()
    .filter((cashier) =>
      cashier
        .tabs()
        .flatMap((tab) => tab.framesOf('PairingState'))
        .some(({ code }) => code !== null && caller.entered(code)),
    )
    .map(({ lane }) => lane.replace(/\D/g, ''));
}

/**
 * No line a call said before "Connected." names an item, an amount or any other fact of a bill. The
 * only number of more than one digit in it is the lane whose code this very caller entered.
 */
export function expectNoProductTextBeforeLink(world: World): void {
  const items = world.services.catalog.items.flatMap((item) =>
    `${item.name} ${item.spokenName} ${item.unit} ${item.unitPlural}`.toLowerCase().split(/\s+/u),
  );
  const itemWord = new RegExp(`\\b(?:${[...new Set(items)].join('|')})(?:s|es)?\\b`, 'i');
  for (const caller of world.callers()) {
    const lanes = lanesEntered(world, caller);
    const lines = caller.lines();
    const linked = lines.indexOf(CONNECTED);
    for (const line of linked < 0 ? lines : lines.slice(0, linked)) {
      expect(line, 'an item before the link').not.toMatch(itemWord);
      // Before the words of a bill, which have "rupees" among them.
      expect(amountsSaid(line), 'an amount before the link').toEqual([]);
      expect(line, 'a word of a bill before the link').not.toMatch(BILL_WORDS);
      for (const run of line.match(/\d+/g) ?? []) {
        expect(run.length === 1 || lanes.includes(run), `a number in "${line}"`).toBe(true);
      }
    }
  }
}

/**
 * The log has no error, no line the logger withheld or cut, no keypad character, and none of: a
 * caller's number, key or part of a key (`keyFormsOf`), call identifier, relay token or words; a
 * cookie; a code; the digits of a lane; the account and signing values.
 */
export function expectCleanServerLog(world: World): void {
  const records = world.capture.records();
  expect(records.length, 'the log was captured').toBeGreaterThan(0);
  const errors = records.filter(({ level }) => Number(level) >= 50).map(({ msg }) => msg);
  failOn(errors.map(String), 'Errors in the server log');
  const codes = world
    .cashiers()
    .flatMap((cashier) => cashier.framesOf('PairingState'))
    .flatMap(({ code }) => (code === null ? [] : [code]));
  const forbidden = [
    ...world.callers().flatMap((caller) => [
      ...formsOf(caller.number),
      ...keyFormsOf(world.services.pairing.callerKey(caller.number)),
      caller.callSid,
      caller.relayToken,
      // Shorter words turn up inside the log's own by chance.
      ...caller.spoken().filter((text) => text.length > 3),
    ]),
    ...world
      .presentedRelays()
      .flatMap(({ callSid, twiml: { relayToken } }) =>
        relayToken === null ? [callSid] : [callSid, relayToken],
      ),
    ...world.cookies().flatMap((cookie) => [cookie, cookie.slice(cookie.indexOf('=') + 1)]),
    ...world.cashiers().map(({ lane }) => lane.replace(/\D/g, '')),
    ...codes,
    SPOKEN_SO_FAR,
    LOCAL_VALUES.accountSid,
    LOCAL_VALUES.signingSecret,
  ];
  for (const [index, line] of world.capture.lines.entries()) {
    for (const mark of [WITHHELD_LINE, REDACTED, TRUNCATED]) {
      const where = line.includes(mark) ? describeLine(line, index, forbidden) : undefined;
      expect(line, where).not.toContain(mark);
    }
  }
  expectCleanLog(world.capture, forbidden);
}

const END_CHECKS: readonly ((world: World) => void)[] = [
  expectEveryLineObserved,
  expectNoReadingInAQuestion,
  expectFramesInOrder,
  expectNoAccidentalStaleness,
  expectEveryQuestionAnswered,
  expectRegistersApart,
  expectNoProductTextBeforeLink,
  expectCleanServerLog,
];

/** A number as written, without the plus sign, without the country code, and its last seven digits. */
function formsOf(number: string): string[] {
  const digits = number.slice(1);
  return [number, digits, digits.slice(1), digits.slice(-7)];
}

/* ------------------------------------------------------------------------------------------ *
 * One lane knows nothing of another
 * ------------------------------------------------------------------------------------------ */

const NUMBER_WORD =
  'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|' +
  'sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|' +
  'hundred|thousand|lakh|crore';

/** Every whole amount in a line, as it is said: "one thousand one hundred forty rupees". */
function amountsSaid(line: string): string[] {
  const amount = new RegExp(`\\b(?:${NUMBER_WORD})(?: (?:${NUMBER_WORD}))* rupees?\\b`, 'gi');
  return (line.match(amount) ?? []).map((said) => said.toLowerCase());
}

/** The items a cashier put on the bill, by the commands sent on the lane's own socket. */
function itemsPutOn(cashier: Cashier): Set<string> {
  const skus = cashier.tabs().flatMap((tab) =>
    tab.sent().flatMap((command) => {
      if (command.type === 'Scan') return [command.sku];
      return command.type === 'LoadSample' ? SAMPLE_ITEMS.map(({ sku }) => sku) : [];
    }),
  );
  return new Set(skus);
}

/** Every amount of a lane's bills and cards, and the items on them, as its register was sent them. */
function billFactsOf(cashier: Cashier): { amounts: Set<number>; items: Set<string> } {
  const amounts = new Set<number>();
  const items = new Set<string>();
  for (const tab of cashier.tabs()) {
    for (const { frame } of tab.received()) {
      if (frame.type === 'Card' || frame.type === 'CardUpdate') {
        // A card states only what its kind has: an item, its price, and the discount of its line.
        const { card } = frame;
        if ('itemName' in card) items.add(card.itemName);
        if ('unitPricePaise' in card) amounts.add(card.unitPricePaise);
        if ('offerDiscountPaise' in card) amounts.add(card.offerDiscountPaise ?? 0);
        continue;
      }
      if (frame.type !== 'Snapshot' && frame.type !== 'Delta') continue;
      const { lines, totalPaise } = frame.type === 'Snapshot' ? frame.basket : frame;
      amounts.add(totalPaise);
      for (const line of lines) {
        items.add(CATALOG.find(({ sku }) => sku === line.sku)?.name ?? line.sku);
        amounts.add(line.unitPricePaise).add(line.extendedNetPaise).add(line.discountPaise);
      }
    }
  }
  amounts.delete(0);
  return { amounts, items };
}

/**
 * From the start of the test to now, nothing of `owner` appeared on the lane or the call of
 * `bystander`: no label, basket, line, card, code, offer, call or number; no item the bystander's
 * own cashier did not put on the bill; and no amount that only the owner's bill holds. An item the
 * bystander's caller named is not counted, since the call may answer that it is not on the bill.
 */
export function expectNothingCrossed(world: World, owner: Party, bystander: Party): void {
  const { cashier, caller } = bystander;
  const shown = shownOn(cashier);
  const said = caller.relay.messages().flatMap(stringsIn);
  const owned = [
    ...ownedByLane(owner.cashier),
    ...ownedByCall(world, owner.caller),
    ...owner.cashier.tabs().flatMap((tab) =>
      tab.received().flatMap(({ frame }) => {
        if (frame.type === 'Delta') return frame.lines.map(({ lineId }) => lineId);
        return frame.type === 'Snapshot' ? frame.basket.lines.map(({ lineId }) => lineId) : [];
      }),
    ),
    owner.cashier.cookie,
  ];
  const from = owner.cashier.lane;
  const findings = [
    ...found(owned, shown, `things of ${from} on the register of ${cashier.lane}`),
    ...found(owned, said, `things of ${from} said to the caller of ${cashier.lane}`),
  ];

  const putOn = itemsPutOn(cashier);
  const ownItems = CATALOG.filter(({ sku }) => putOn.has(sku)).map(({ name }) => name);
  const facts = billFactsOf(cashier);
  for (const name of facts.items) {
    if (!ownItems.includes(name)) {
      findings.push(`an item on ${cashier.lane} that its cashier never put there: ${name}`);
    }
  }

  const ownerFacts = billFactsOf(owner.cashier);
  const named = caller.spoken().join(' ').toLowerCase();
  const foreignItems = [...ownerFacts.items].filter(
    (name) => !facts.items.has(name) && !named.includes(name.toLowerCase()),
  );
  const foreignAmounts = [...ownerFacts.amounts]
    .filter((amount) => !facts.amounts.has(amount))
    .map(inWords);
  for (const line of caller.lines()) {
    for (const name of foreignItems) {
      if (new RegExp(`\\b${name}\\b`, 'i').test(line)) {
        findings.push(`an item of ${from} in "${line}"`);
      }
    }
    if (amountsSaid(line).some((amount) => foreignAmounts.includes(amount))) {
      findings.push(`an amount of ${from} in "${line}"`);
    }
  }
  failOn(findings, 'Something crossed');
}

/** Where a lane and its call stood at one moment, for `expectUntouched`. */
export interface LaneMark {
  readonly world: World;
  readonly party: Party;
  readonly frames: readonly number[];
  readonly messages: number;
  readonly bill: string;
  readonly writes: number;
}

/** Marks where a lane and its call stand now. Settle first, with nothing still playing. */
export function markLane(world: World, party: Party): LaneMark {
  const { cashier, caller } = party;
  return {
    world,
    party,
    frames: cashier.tabs().map((tab) => tab.received().length),
    messages: caller.relay.messages().length,
    bill: billHeld(world, cashier),
    writes: cashier.writes().length,
  };
}

function billHeld(world: World, cashier: Cashier): string {
  return JSON.stringify(world.services.store.current(cashier.lane)?.basket ?? null);
}

/**
 * The bystander check. From the mark to now the register of the marked lane was sent nothing but
 * answers to its own commands, its call was sent nothing at all, its bill and revision are as they
 * were, on the screen and in the register, and it holds no card. With `owner`, also that nothing of
 * the owner's lane or call ever appeared there (`expectNothingCrossed`). The register is looked at
 * first: a write to it is read to the call too (F03), and is found where it began.
 */
export function expectUntouched(mark: LaneMark, owner?: Party): void {
  const { world, party } = mark;
  const { cashier, caller } = party;
  const { lane } = cashier;
  const tabs = cashier.tabs();
  expect(tabs.length, `tabs of ${lane}`).toBe(mark.frames.length);
  for (const [index, tab] of tabs.entries()) {
    const own = new Set(tab.sent().map(({ actionId }) => actionId));
    const others = tab
      .received()
      .slice(mark.frames[index])
      .map(({ frame }) => frame)
      .filter((frame) => frame.type !== 'Ack' || !own.has(frame.actionId));
    expect(others, `sent to the register of ${tab.name}`).toEqual([]);
    expect(tab.cards(), `cards on ${tab.name}`).toEqual([]);
  }
  expect(caller.relay.messages().slice(mark.messages), `sent to the call of ${lane}`).toEqual([]);
  expect(billHeld(world, cashier), `the bill of ${lane}`).toBe(mark.bill);
  expect(cashier.writes().length, `writes to the register of ${lane}`).toBe(mark.writes);
  expect(world.services.requests.openCards(lane), `open requests of ${lane}`).toEqual([]);
  if (owner !== undefined) expectNothingCrossed(world, owner, party);
}
