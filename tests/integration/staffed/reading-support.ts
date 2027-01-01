import { expect } from 'vitest';

import { CATALOG, ITEMS, type DemoItem } from '../../e2e/register/demo-data.js';
import { relayFrame, sentencesOf } from '../../support/mock-relay-caller/index.js';
import {
  APPLIED,
  BRISK_WORD_MS,
  CODE_PROMPT,
  CONNECTED,
  HOW_TO_CHANGE,
  NOTHING_SCANNED,
  NUMBER_A,
  WAITING_FOR_CASHIER,
  laneReadback,
  openWorld,
  playingMs,
  type Caller,
  type Cashier,
  type OpeningBill,
  type World,
  type WorldOptions,
} from './helpers/index.js';
import { SPOKEN_SO_FAR } from './helpers/caller.js';

/*
 * A shopper who listens while their bill is read aloud (docs/TEST_PLAN.md, T02 and T05;
 * docs/FEATURES.md, F03), and a check of what this shopper knows.
 *
 * What was told is taken from the sentences alone, as a person would take it: the item that is named,
 * how many, what they cost, which discount, and the total. Nothing asks the call, its log or its code
 * what it meant to say. The bill it is compared with is the one on the register's screen.
 *
 * - `factsOf` reads one line of the call.
 * - `Ear` is the shopper: lines play one after another at a pace, each is over when its time is, and
 *   whatever the shopper does cuts off what plays, as on a phone.
 * - `audit` goes through everything that was said and fails on a wrong fact, on a fact told twice and
 *   on a fact that was never told.
 */

/* ------------------------------------------------------------------------------------------ *
 * Numbers as they are said
 * ------------------------------------------------------------------------------------------ */

const SMALL_NUMBERS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const LARGE: Readonly<Record<string, number>> = { thousand: 1_000, lakh: 100_000 };

const NUMBER_WORD = [...SMALL_NUMBERS, ...TENS, 'hundred', ...Object.keys(LARGE)].join('|');
/** One number in words: "two", "ninety nine", "one thousand one hundred forty". */
const NUMBER = `(?:${NUMBER_WORD})(?:[ -](?:${NUMBER_WORD}))*`;
/** An amount in words: "two hundred forty rupees", with paise when there are any. */
const AMOUNT = `(${NUMBER}) rupees?(?: and (${NUMBER}) paise)?`;

/** The number that these words say. */
export function numberIn(words: string): number {
  let whole = 0;
  let part = 0;
  for (const word of words.toLowerCase().split(/[ -]/u)) {
    const small = SMALL_NUMBERS.indexOf(word);
    const tens = TENS.indexOf(word);
    const large = LARGE[word];
    if (small >= 0) part += small;
    else if (tens >= 0) part += (tens + 2) * 10;
    else if (word === 'hundred') part *= 100;
    else if (large !== undefined) {
      whole += part * large;
      part = 0;
    } else throw new Error(`"${words}" is no number.`);
  }
  return whole + part;
}

const paiseIn = (rupees: string, paise: string | undefined): number =>
  numberIn(rupees) * 100 + (paise === undefined ? 0 : numberIn(paise));

/* ------------------------------------------------------------------------------------------ *
 * What one line tells
 * ------------------------------------------------------------------------------------------ */

/** What is told of an item. Null for what the words leave open. */
export interface ItemFacts {
  readonly quantity: number | null;
  readonly pricePaise: number | null;
  readonly discountPaise: number | null;
}

/** What one line of the call tells of the bill. */
export interface LineAccount {
  /** By the name of the item, as the catalog writes it. */
  readonly items: ReadonlyMap<string, ItemFacts>;
  readonly totals: readonly number[];
  /** The store's offers that are said to be open still, by item. */
  readonly offers: ReadonlyMap<string, number>;
}

const NAMES = CATALOG.map(({ name }) => name);
const ANY_NAME = new RegExp(`\\b(?:${NAMES.join('|')})\\b`, 'gi');
const nameOf = (found: string): string =>
  NAMES.find((name) => name.toLowerCase() === found.toLowerCase()) ?? found;

const UNITS = '(?:packets?|bags?|loaf|loaves|box|boxes)';
const TAKEN_OFF = /\b(?:(?:was|were) taken off your bill|(?:is|are) no longer on the bill)\b/;

const OFF: ItemFacts = { quantity: 0, pricePaise: null, discountPaise: null };

/** What a stretch of words says of the one item it is about; null when it says nothing of it. */
function factsIn(words: string): ItemFacts | null {
  const count = new RegExp(`\\b(${NUMBER}) ${UNITS}\\b`, 'i').exec(words);
  const discount = new RegExp(`\\bdiscount of ${AMOUNT}`, 'i').exec(words);
  const without = /\b(?:no longer has a|without a) discount\b/i.test(words);
  const price = new RegExp(`\\b${AMOUNT}`, 'i').exec(
    words.replace(new RegExp(`\\bdiscount of ${AMOUNT}`, 'gi'), ''),
  );
  if (count === null && discount === null && price === null && !without) return null;
  return {
    // One of an item is named with no count: "Bread, one hundred rupees".
    quantity: count?.[1] !== undefined ? numberIn(count[1]) : price === null ? null : 1,
    pricePaise: price?.[1] === undefined ? null : paiseIn(price[1], price[2]),
    // A price with no word of a discount is a price without one.
    discountPaise:
      discount?.[1] !== undefined
        ? paiseIn(discount[1], discount[2])
        : without || price !== null
          ? 0
          : null,
  };
}

/** What a second sentence about the same item adds to the first. */
function joined(before: ItemFacts | undefined, more: ItemFacts): ItemFacts {
  if (before === undefined) return more;
  const discountPaise =
    more.discountPaise === 0 && before.discountPaise !== null && more.pricePaise !== null
      ? before.discountPaise
      : (more.discountPaise ?? before.discountPaise);
  return {
    quantity: more.quantity ?? before.quantity,
    pricePaise: more.pricePaise ?? before.pricePaise,
    discountPaise,
  };
}

/** What one line of the call tells of the bill, read from its words alone. */
export function factsOf(line: string): LineAccount {
  const items = new Map<string, ItemFacts>();
  const totals: number[] = [];
  const offers = new Map<string, number>();
  const note = (name: string, facts: ItemFacts | null): void => {
    if (facts !== null) items.set(name, joined(items.get(name), facts));
  };
  let about: string | null = null;
  for (const sentence of line.split(/(?<=[.?!])\s+/u)) {
    const total = new RegExp(`\\btotal is ${AMOUNT}`, 'i').exec(sentence);
    if (total?.[1] !== undefined) {
      totals.push(paiseIn(total[1], total[2]));
      about = null;
      continue;
    }
    const named = [...sentence.matchAll(ANY_NAME)].map(({ 0: found, index }) => ({
      name: nameOf(found),
      from: index,
      to: index + found.length,
    }));
    const offer = new RegExp(`\\bhas an offer of ${AMOUNT} off\\b`, 'i').exec(sentence);
    if (offer?.[1] !== undefined && named[0] !== undefined) {
      offers.set(named[0].name, paiseIn(offer[1], offer[2]));
      about = null;
      continue;
    }
    // "..., but bread and tea were taken off your bill": every name after the "but".
    const goneFrom = TAKEN_OFF.test(sentence) ? Math.max(0, sentence.lastIndexOf(', but ')) : null;
    for (const [index, { name, from, to }] of named.entries()) {
      if (goneFrom !== null && from >= goneFrom) items.set(name, OFF);
      else note(name, factsIn(sentence.slice(to, named[index + 1]?.from)));
    }
    if (named.length === 0 && about !== null) note(about, factsIn(sentence));
    about = named.at(-1)?.name ?? about;
  }
  return { items, totals, offers };
}

/* ------------------------------------------------------------------------------------------ *
 * The bill on the screen
 * ------------------------------------------------------------------------------------------ */

/** What the register holds, as far as a shopper can know it. */
export interface BillShown {
  readonly items: ReadonlyMap<string, ItemFacts>;
  readonly totalPaise: number;
}

interface BasketShown {
  readonly lines: readonly {
    readonly sku: string;
    readonly quantity: number;
    readonly extendedNetPaise: number;
    readonly discountPaise: number;
  }[];
  readonly totalPaise: number;
}

export function billShown({ lines, totalPaise }: BasketShown): BillShown {
  const items = lines
    .filter(({ quantity }) => quantity > 0)
    .map(({ sku, quantity, extendedNetPaise, discountPaise }) => {
      const name = CATALOG.find((item) => item.sku === sku)?.name ?? sku;
      return [name, { quantity, pricePaise: extendedNetPaise, discountPaise }] as const;
    });
  return { items: new Map(items), totalPaise };
}

/* ------------------------------------------------------------------------------------------ *
 * The shopper who listens
 * ------------------------------------------------------------------------------------------ */

/** One line that the call said. */
export interface Utterance {
  /** When it was said, and when it was heard to its end or cut off; null while it waits or plays. */
  readonly at: number;
  over: number | null;
  readonly text: string;
  /** True when the shopper did not hear it to its end. */
  cut: boolean;
  /** When its turn to play comes to an end, if nothing cuts it off. */
  readonly endsAt: number;
  /** Its sentences that were not reported as played yet, each with the time at which it ends. */
  readonly ends: { readonly at: number; readonly text: string }[];
  /** The bill just before it was said and as it was said: the two differ only within one step. */
  readonly bills: readonly BillShown[];
}

/** What is done just before and just after the words or the key, with no time between. */
export interface InTheSameMoment {
  readonly before?: () => void;
  readonly after?: () => void;
}

/** How closely a moment is found. */
const STEP_MS = 500;
/** Nobody has to wait longer than this for a line that is still to come by itself. */
const SILENCE_MS = 12_000;

export class Ear {
  readonly world: World;
  readonly caller: Caller;
  readonly said: Utterance[] = [];
  readonly #bill: () => BasketShown;
  readonly #wordMs: number;
  #before: BillShown;
  /** How many lines of the call were taken in, those from before this began included. */
  #taken = 0;
  /** The shoppers who listen while this one does, this one among them. */
  #company: readonly Ear[] = [this];

  /** Listens from now on, with the last line of the call just beginning to play. */
  constructor(
    world: World,
    caller: Caller,
    bill: () => BasketShown,
    { wordMs = BRISK_WORD_MS } = {},
  ) {
    this.world = world;
    this.caller = caller;
    this.#bill = bill;
    this.#wordMs = wordMs;
    this.#before = billShown(bill());
    this.#taken = caller.lines().length - 1;
    this.take();
  }

  #send(...frame: Parameters<typeof relayFrame>): void {
    this.caller.relay.sendFrame(relayFrame(...frame));
  }

  /** Takes in what the call has said since this was last done. */
  take(): void {
    const bill = billShown(this.#bill());
    // The helpers fail a test in which a line was never asked for.
    this.caller.heard();
    const now = this.world.now();
    for (const text of this.caller.lines().slice(this.#taken)) {
      const last = this.playing().at(-1);
      if (last === undefined) this.#send('callSpeaking', { state: 'on' });
      const from = Math.max(now, last?.endsAt ?? 0);
      const endsAt = from + playingMs(text, this.#wordMs);
      const ends = sentencesOf(text).map((sentence, index, all) => ({
        at:
          index === all.length - 1
            ? endsAt
            : from + playingMs(all.slice(0, index + 1).join(' '), this.#wordMs),
        text: sentence,
      }));
      const bills = [this.#before, bill];
      this.said.push({ at: now, over: null, text, cut: false, endsAt, ends, bills });
      this.#taken += 1;
    }
    this.#before = bill;
  }

  /** The lines that play or wait to be played now, oldest first. */
  playing(): readonly Utterance[] {
    return this.said.filter(({ over }) => over === null);
  }

  /** What was said from this line on, as text. */
  since(from: number): string[] {
    return this.said.slice(from).map(({ text }) => text);
  }

  /** How many lines were said so far: a mark for `since`. */
  get count(): number {
    return this.said.length;
  }

  /** These shoppers are on the phone at the same time: whenever one of them listens, all do. */
  static together(...ears: readonly Ear[]): void {
    for (const ear of ears) ear.#company = ears;
  }

  /** So much time passes, and each sentence is reported as played when its time is over. */
  async pass(ms: number): Promise<void> {
    const until = this.world.now() + ms;
    for (let now = this.world.now(); now < until; now = this.world.now()) {
      const next = Math.min(until, now + STEP_MS, ...this.#company.map((ear) => ear.#nextEnd()));
      await this.world.pass(Math.max(1, next - now));
      let over = false;
      for (const ear of this.#company) {
        ear.take();
        over = ear.#report() || over;
      }
      if (!over) continue;
      await this.world.settle();
      for (const ear of this.#company) ear.take();
    }
  }

  /** When the next sentence of what plays ends. */
  #nextEnd(): number {
    return Math.min(...this.playing().flatMap(({ ends }) => ends.slice(0, 1).map(({ at }) => at)));
  }

  /** The platform reports each sentence whose time is over. True when there was one. */
  #report(): boolean {
    const now = this.world.now();
    let reported = false;
    for (const line of this.playing()) {
      while (line.ends[0] !== undefined && line.ends[0].at <= now) {
        const sentence = line.ends.shift();
        this.#send('speechPlayed', { text: sentence?.text ?? '' });
        reported = true;
      }
      if (line.ends.length > 0) break;
      line.over = line.endsAt;
      this.#finish(line);
    }
    if (reported && this.playing().length === 0) this.#send('callSpeaking', { state: 'off' });
    return reported;
  }

  /** The scripted tracker is told that the line was heard to its end. The event tracker knows it. */
  #finish(line: Utterance): void {
    const trackers = this.world.trackers();
    if (trackers === null) return;
    const tracker = trackers[this.world.callers().indexOf(this.caller)];
    const { id, text } = tracker?.sent()[this.#indexOf(line)] ?? {};
    if (id === undefined || text !== line.text) throw new Error('The tracker lost a line.');
    if (tracker?.answer(id) === 'not-finished') tracker.finish(id);
  }

  /** The place of a line among all that the call has said. */
  #indexOf(line: Utterance): number {
    return this.#taken - this.said.length + this.said.indexOf(line);
  }

  /** Something happens that takes no time of the shopper's. */
  async during<T>(happens: Promise<T>): Promise<T> {
    const result = await happens;
    this.take();
    return result;
  }

  /** Time passes until nothing plays and nothing has come for a good while. */
  async quiet(silenceMs = SILENCE_MS, mostMs = 300_000): Promise<void> {
    const until = this.world.now() + mostMs;
    let silence = 0;
    while (silence < silenceMs) {
      if (this.world.now() > until) throw new Error('The call does not stop talking.');
      const before = this.count;
      await this.pass(STEP_MS);
      silence = this.count > before || this.playing().length > 0 ? 0 : silence + STEP_MS;
    }
  }

  /** Time passes until a line like this plays or waits to, and gives it. One that is over is none. */
  async until(
    like: RegExp | string,
    mostMs = 60_000,
    from = this.count - this.playing().length,
  ): Promise<Utterance> {
    const until = this.world.now() + mostMs;
    for (;;) {
      const found = this.said
        .slice(from)
        .find(({ text }) => (typeof like === 'string' ? text === like : like.test(text)));
      if (found !== undefined) return found;
      if (this.world.now() > until) {
        throw new Error(`Not said: ${String(like)}. Said: ${this.since(from).join(' | ')}`);
      }
      await this.pass(STEP_MS / 2);
    }
  }

  /** Time passes until this line is over and its turn has come to an end. */
  async heardOut(line: Utterance | undefined = this.playing().at(-1)): Promise<void> {
    while (line !== undefined && line.over === null) {
      await this.pass(Math.max(1, Math.min(STEP_MS, line.endsAt - this.world.now())));
    }
  }

  /* What the shopper does. Each cuts off what plays, as the platform does. */

  /** What plays is cut off now: nobody hears the rest of it, nor what waits behind it. */
  #cutOff(): boolean {
    const playing = this.playing();
    const now = this.world.now();
    for (const line of playing) {
      line.cut = true;
      line.over = now;
    }
    return playing.length > 0;
  }

  /**
   * The platform reports that what plays was cut off. The server reads the report and what was sent
   * with it before its clock runs, so nothing is answered between a key and the cut it makes.
   */
  async #interrupt(): Promise<void> {
    if (this.#cutOff()) {
      this.#send('callSpeaking', { state: 'off' });
      this.caller.relay.interrupt(SPOKEN_SO_FAR);
    }
    await this.caller.relay.sync();
    await this.world.settle();
    this.take();
  }

  /** A sound cuts off what plays, and no words come of it. */
  async noise(): Promise<void> {
    this.#send('callerSpeaking', { state: 'on' });
    await this.#interrupt();
    await this.pass(800);
    this.#send('callerSpeaking', { state: 'off' });
    await this.world.settle();
    this.take();
  }

  /** One key after another. Gives what was said at once. */
  async press(keys: string, { before, after }: InTheSameMoment = {}): Promise<string[]> {
    const from = this.count;
    before?.();
    this.caller.relay.press(keys);
    after?.();
    await this.#interrupt();
    return this.since(from);
  }

  /** The caller speaks, also over what plays, for 0.8 seconds. Gives what was said to it at once. */
  async say(
    words: string,
    { during, before, after }: InTheSameMoment & { readonly during?: () => void } = {},
  ): Promise<string[]> {
    const from = this.count;
    this.#send('callerSpeaking', { state: 'on' });
    await this.#interrupt();
    await this.pass(400);
    during?.();
    await this.pass(400);
    this.#send('callerSpeaking', { state: 'off' });
    before?.();
    this.caller.relay.say(words);
    after?.();
    await this.world.settle();
    this.take();
    return this.since(from);
  }

  /** As `say`, once the caller has been silent as long as an answer to a question has to wait. */
  async answer(
    words: string,
    beside: Parameters<Ear['say']>[1] = {},
    afterMs = 3_200,
  ): Promise<string[]> {
    await this.pass(afterMs);
    return this.say(words, beside);
  }
}

/* ------------------------------------------------------------------------------------------ *
 * What the shopper knows
 * ------------------------------------------------------------------------------------------ */

/** The lines about a bill that is being read that state nothing of it. */
export const READING_TALK: readonly string[] = [NOTHING_SCANNED, HOW_TO_CHANGE];

/**
 * True for a line that the call reads of the bill by itself, by its words: an item it begins with and
 * says something of, a total, or what is taken off. An answer, a readback and an outcome are none.
 */
export function isReading(line: string): boolean {
  if (READING_TALK.includes(line)) return true;
  if (/on the register|Ask the cashier|changed on the bill|already|no longer on|\?$/.test(line)) {
    return false;
  }
  if (/^Your current total is /.test(line)) return true;
  const { items } = factsOf(line);
  return items.size > 0 && new RegExp(`^(?:${NAMES.join('|')})\\b`, 'i').test(line);
}

/**
 * For `accountOf` on a call in which more is said than the bill that is read: a question, an answer and
 * a message about a request tell nothing of it here, but for the outcomes given, each of which tells
 * these items and the total in its words.
 */
export function onlyReading(
  outcomes: Readonly<Record<string, Readonly<Record<string, ItemFacts>>>> = {},
): (line: string) => LineAccount {
  return (line) => {
    const outcome = outcomes[line];
    if (outcome !== undefined) {
      return { ...factsOf(line), items: new Map(Object.entries(outcome)) };
    }
    return isReading(line) ? factsOf(line) : { items: new Map(), totals: [], offers: new Map() };
  };
}

const show = (facts: ItemFacts | undefined): string =>
  facts === undefined
    ? 'nothing'
    : `${String(facts.quantity)} for ${String(facts.pricePaise)}, ${String(facts.discountPaise)} off`;

/** True when the words say nothing else than the bill does. */
const agrees = (told: ItemFacts, { items }: BillShown, name: string): boolean => {
  const line = items.get(name);
  if (line === undefined) return told.quantity === 0;
  return (['quantity', 'pricePaise', 'discountPaise'] as const).every(
    (part) => told[part] === null || told[part] === line[part],
  );
};

/** True when the words say nothing else than the shopper was told before. */
const known = (told: ItemFacts, before: ItemFacts | undefined): boolean => {
  if (told.quantity === 0) return before === undefined || before.quantity === 0;
  if (before === undefined || before.quantity === 0) return false;
  return (['quantity', 'pricePaise', 'discountPaise'] as const).every(
    (part) => told[part] === null || told[part] === before[part],
  );
};

/** What matters of a line for what the shopper knows. */
export type SaidLine = Pick<Utterance, 'text' | 'cut' | 'bills'>;

export interface AuditOptions {
  /** Lines that may say again what is known, such as an answer to the shopper. Default: none. */
  readonly mayRepeat?: (line: SaidLine, index: number) => boolean;
  /** What a line tells. Default: what its words say, whatever kind of line it is. */
  readonly accountOf?: (line: string) => LineAccount;
  /** False when something is still unsaid at the end, as with the reading turned down. */
  readonly complete?: boolean;
  /** What the shopper knew when it began. Default: nothing. */
  readonly knew?: BillShown;
}

export interface Known {
  readonly items: ReadonlyMap<string, ItemFacts>;
  readonly totalPaise: number | null;
}

/** Everything that is wrong with what was told, in words. Empty when nothing is. */
export function problemsOf(
  said: readonly SaidLine[],
  bill: BillShown,
  { mayRepeat = () => false, accountOf = factsOf, complete = true, knew }: AuditOptions = {},
): { readonly problems: string[]; readonly known: Known } {
  const problems: string[] = [];
  const items = new Map<string, ItemFacts>(knew?.items ?? []);
  let totalPaise: number | null = knew?.totalPaise ?? null;
  for (const [index, line] of said.entries()) {
    const { text, bills, cut } = line;
    const account = accountOf(text);
    const repeats = mayRepeat(line, index);
    for (const [name, told] of account.items) {
      if (!bills.some((shown) => agrees(told, shown, name))) {
        problems.push(`not as the bill stood: "${text}" (${name}: ${show(told)})`);
      }
      if (!repeats && known(told, items.get(name))) problems.push(`told before: "${text}"`);
      if (!cut) items.set(name, joined(told.quantity === 0 ? undefined : items.get(name), told));
      if (!cut && told.quantity !== 0 && told.pricePaise !== null) items.set(name, told);
    }
    for (const total of account.totals) {
      if (!bills.some((shown) => shown.totalPaise === total)) {
        problems.push(`not the total as the bill stood: "${text}"`);
      }
      if (!repeats && total === totalPaise) problems.push(`the same total again: "${text}"`);
      if (!cut) totalPaise = total;
    }
  }
  if (complete) {
    for (const [name, line] of bill.items) {
      const told = items.get(name);
      if (told === undefined || !agrees(told, bill, name) || told.quantity !== line.quantity) {
        problems.push(`not known at the end: ${name} is ${show(line)}, told ${show(told)}`);
      }
    }
    for (const [name, told] of items) {
      if (told.quantity !== 0 && !bill.items.has(name)) {
        problems.push(`not known at the end: ${name} is off the bill, told ${show(told)}`);
      }
    }
    if (totalPaise !== bill.totalPaise && !(bill.items.size === 0 && totalPaise === null)) {
      problems.push(`the last total told is ${String(totalPaise)}, not ${String(bill.totalPaise)}`);
    }
  }
  return { problems, known: { items, totalPaise } };
}

/** Fails unless the shopper was told the bill, right, and every part of it once. */
export function audit(ear: Ear, bill: BasketShown, options: AuditOptions = {}): Known {
  const { problems, known: told } = problemsOf(ear.said, billShown(bill), options);
  expect(problems, timeline(ear)).toEqual([]);
  expectNoBillInLog(ear);
  return told;
}

const BILL_WORD =
  /\b(?:coffees?|instant|filter|rice|bread|tea|packets?|loaf|loaves|bags?|box(?:es)?|rupees?|paise)\b/i;
/** The name of a log field that would hold a fact of a bill. */
const BILL_FIELD = /quantit|paise|price|amount|discount|sku|itemName|lineId/i;

/** No log line names an item, an amount, a count or a unit of any bill of these calls. */
export function expectNoBillInLog({ world, said }: Pick<Ear, 'world' | 'said'>): void {
  const logged = world.capture.textWithoutLoggerNumbers();
  expect(logged, 'a word of a bill in the log').not.toMatch(BILL_WORD);
  const amounts = said
    .flatMap(({ bills }) =>
      bills.flatMap(({ items, totalPaise }) => [
        totalPaise,
        ...[...items.values()].map(({ pricePaise }) => pricePaise),
      ]),
    )
    .filter((amount) => amount !== 0);
  for (const record of world.capture.records()) {
    for (const [field, value] of Object.entries(record)) {
      expect(field, 'a field for a fact of a bill').not.toMatch(BILL_FIELD);
      if (typeof value === 'number' && !/time|ms$|at$|port|pid/i.test(field)) {
        expect(amounts, `an amount in the log field ${field}`).not.toContain(value);
      }
    }
  }
}

/** Everything that was said, with its time in ms, for the message of a check that fails. */
export function timeline({ said }: Ear): string {
  const start = said[0]?.at ?? 0;
  return said
    .map(({ at, over, text, cut }) => {
      const end = over === null ? '...' : String(over - start);
      return `${String(at - start)} to ${end}${cut ? ' (cut)' : ''}: ${text}`;
    })
    .join('\n');
}

/** How many lines tell something of this item. */
export const tellingsOf = (lines: readonly string[], { name }: DemoItem): string[] =>
  lines.filter((line) => isReading(line) && factsOf(line).items.has(name));

/** Nothing neutral about these words: an item scanned twice is two of it. */
export const BLAMING =
  /\b(?:duplicate|mistakes?|extra|twice|error|wrong|double|by accident|sav(?:e|es|ed|ing)|suspicious)\b/i;

/* ------------------------------------------------------------------------------------------ *
 * The start
 * ------------------------------------------------------------------------------------------ */

export interface Listening {
  readonly world: World;
  readonly cashier: Cashier;
  readonly caller: Caller;
  readonly ear: Ear;
}

/** As `World.pair`, by a caller who hears each line to its end before the next step. */
async function linkHeardOut(world: World, cashier: Cashier, caller: Caller): Promise<void> {
  const heardOut = async (): Promise<void> => {
    if (world.trackers() === null) await caller.relay.playOut({ pass: (ms) => world.pass(ms) });
    else await caller.hearOut();
  };
  await heardOut();
  expect(await caller.press('2')).toEqual([CODE_PROMPT]);
  await heardOut();
  expect(await cashier.issueCode()).toEqual(APPLIED);
  expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
  await heardOut();
  expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
  await heardOut();
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([CONNECTED]);
}

/** A call that was just linked to a lane with this bill: "Connected." is playing, and no more. */
export async function justLinked(
  bill: OpeningBill = 'sample',
  options: WorldOptions & { readonly in?: World; readonly number?: string } = {},
): Promise<Listening> {
  const { in: shop, number = NUMBER_A, ...settings } = options;
  const world = shop ?? (await openWorld(settings));
  const cashier = await world.openLane(bill);
  const caller = await world.dial(number);
  await linkHeardOut(world, cashier, caller);
  // As the register holds it. A screen that is not connected would show an old one.
  const held = () => world.services.store.current(cashier.lane)?.basket ?? cashier.bill();
  const ear = new Ear(world, caller, held);
  return { world, cashier, caller, ear };
}

/** The same once the whole bill was read out and nothing more comes. */
export async function readOut(
  bill: OpeningBill = 'sample',
  options: Parameters<typeof justLinked>[1] = {},
): Promise<Listening> {
  const listening = await justLinked(bill, options);
  await listening.ear.quiet(6_000);
  audit(listening.ear, listening.cashier.bill());
  return listening;
}

/** One after another, as fast as the scanner goes, with no time between them. */
export async function scanAll(
  { cashier, ear }: Pick<Listening, 'cashier' | 'ear'>,
  ...items: readonly DemoItem[]
): Promise<void> {
  for (const item of items) expect(await ear.during(cashier.scan(item))).toEqual(APPLIED);
}

export { ITEMS };
