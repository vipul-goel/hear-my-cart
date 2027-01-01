import type { Sku } from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';
import type { FakeScheduler } from '@hear-my-cart/domain/testing';

import type { BasketFacts, BasketView, LineFacts } from '../../../../../services/facade.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  piece,
  prompt,
  sentencesOf,
  type Wire,
} from '../../../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../../../session/speaking-time.js';
import { offerOn } from '../../../../templates/query/offers.js';
import { moneyInWords, unitsOf } from '../../../../templates/query/words.js';
import { HOW_TO_CHANGE, NOTHING_NEW } from '../../../../templates/reading/index.js';
import { wordsResolver, type WordsResolver } from '../../../controller/key-lines-support.js';
import type { ReadingCall, ReadingLevel, ReadingLine, ReadingPlace } from '../../index.js';
import { longCatalog } from '../../test-support.js';
import {
  callThatReads,
  type CallThatReads,
  type ReadingCallOptions,
  type SentLine,
} from '../test-support.js';

/*
 * The other end of a call that reads its bill, for the random walks (`walks.test.ts`): the phone line,
 * which plays what the call says and reports it as on a live call, and a shopper, who knows of the
 * bill what was played to its end.
 *
 * Neither asks the reading anything. What a line of it told is taken from its words, and what any
 * other line told from the facts that it states, by rules of their own, so that it can be held against
 * the bill. Each line of the reading is looked at as it is sent: whether anything should have held it,
 * whether its words fit the bill as it is then, and whether it tells anything new.
 */

/* ------------------------------------------------------------------------------------------ *
 * The phone line
 * ------------------------------------------------------------------------------------------ */

/** From a line sent in silence to the moment it begins to play, as on live calls. */
const OPENING_MS = 270;

interface PhoneLineOptions {
  readonly scheduler: FakeScheduler;
  /** How long a line plays, as a share of the time that the call allows for it. */
  readonly pace: number;
  /** Hands the call these messages of the platform, one right after the other. */
  readonly hear: (...wires: readonly Wire[]) => void;
  /** This line was played to its end. Told before the platform's message about it. */
  readonly finished: (line: SentLine) => void;
  /** These lines were cut off. Told before the platform's message about it. */
  readonly cutOff: (lines: readonly SentLine[]) => void;
}

/** The platform's side of speech on one call. Lines play one after another, in the order sent. */
export interface PhoneLine {
  /** How many lines are still to be heard, the one that plays included. */
  waiting(): number;
  sent(line: SentLine): void;
  /**
   * The caller presses a key. It cuts off what plays, with every line behind it, and the platform
   * reports that so long after the key. A line that the call sends for the key is played after it.
   */
  key(key: string, reportedAfterMs: number): void;
  /** The caller begins to speak. It cuts the call off, unless the call does not take speech now. */
  voice(paused: boolean): void;
  /** The caller falls silent. `words` is what was understood of it; null for a sound alone. */
  silence(words: string | null): void;
  /** The platform reports an error, and the line that was sent last is lost unless it was heard. */
  fails(): void;
}

/** What the platform reports of speech that was cut off: how the first line of it begins. */
const beginningOf = ([first]: readonly SentLine[]): Wire =>
  piece((first?.text ?? '').split(' ').slice(0, 2).join(' '));

function createPhoneLine(options: PhoneLineOptions): PhoneLine {
  const { scheduler, pace, hear, finished, cutOff } = options;
  /** Sent, and neither played to their end nor cut off. */
  let unheard: readonly SentLine[] = [];
  let playing = false;
  let timer: TimerHandle | null = null;

  const after = (ms: number, then: () => void): void => {
    timer = scheduler.schedule(ms, () => {
      timer = null;
      then();
    });
  };

  const drop = (lines: readonly SentLine[]): void => {
    timer?.cancel();
    timer = null;
    unheard = unheard.filter((line) => !lines.includes(line));
  };

  const play = (): void => {
    const [line] = unheard;
    if (line === undefined) {
      playing = false;
      hear(SPEECH_OFF);
      goOn();
      return;
    }
    after(Math.round(estimatedSpeakingMs(line.text) * pace), () => {
      unheard = unheard.filter((other) => other !== line);
      finished(line);
      hear(...sentencesOf(line.text).map(piece));
      play();
    });
  };

  function goOn(): void {
    if (timer !== null || playing || unheard.length === 0) return;
    after(OPENING_MS, () => {
      playing = true;
      hear(SPEECH_ON);
      play();
    });
  }

  return {
    waiting: () => unheard.length,
    sent(line) {
      unheard = [...unheard, line];
      goOn();
    },
    key(key, reportedAfterMs) {
      const cut = playing ? unheard : [];
      if (cut.length > 0) {
        drop(cut);
        after(reportedAfterMs, () => {
          playing = false;
          cutOff(cut);
          hear(SPEECH_OFF, beginningOf(cut), INTERRUPT);
          goOn();
        });
      }
      hear(keyPress(key));
    },
    voice(paused) {
      const cut = paused ? [] : unheard;
      if (cut.length === 0) {
        hear(CALLER_ON);
        return;
      }
      const begun = playing;
      drop(cut);
      playing = false;
      cutOff(cut);
      hear(CALLER_ON, ...(begun ? [SPEECH_OFF, beginningOf(cut)] : []), INTERRUPT);
      goOn();
    },
    silence(words) {
      hear(CALLER_OFF, ...(words === null ? [] : [prompt(words)]));
    },
    fails() {
      const begun = playing && unheard.length === 1;
      if (unheard.length === 1) drop(unheard);
      else unheard = unheard.slice(0, -1);
      if (begun) playing = false;
      hear(...(begun ? [SPEECH_OFF] : []), PLATFORM_ERROR);
      goOn();
    },
  };
}

/* ------------------------------------------------------------------------------------------ *
 * The bill, and what is known of it
 * ------------------------------------------------------------------------------------------ */

/** What is known of an item. A null part is not known. */
export interface Known {
  /** Zero for an item that is off the bill. */
  readonly quantity: number | null;
  readonly linePricePaise: number | null;
  readonly discountPaise: number | null;
}

const OFF_THE_BILL: Known = { quantity: 0, linePricePaise: null, discountPaise: null };
const NOT_KNOWN: Known = { quantity: null, linePricePaise: null, discountPaise: null };

/** What someone knows of the bill. */
interface Picture {
  readonly items: ReadonlyMap<Sku, Known>;
  readonly totalPaise: number | null;
  /** The items of which was told that the store has an offer. */
  readonly offers: ReadonlySet<Sku>;
}

const NOTHING_KNOWN: Picture = { items: new Map(), totalPaise: null, offers: new Set() };

/** What someone knows once a line was heard too. */
type Tells = (before: Picture) => Picture;

/** The catalog of every walk, and the words by which a line names an item of it. */
const CATALOG = longCatalog();
const NAMES = CATALOG.items.map(
  ({ sku, spokenName }) => [sku, new RegExp(`\\b${spokenName}\\b`, 'iu')] as const,
);

const namedIn = (words: string): Sku[] =>
  NAMES.filter(([, name]) => name.test(words)).map(([sku]) => sku);

const lineOf = (bill: BasketFacts, sku: Sku): LineFacts | undefined =>
  bill.lines.find(({ item, quantity }) => item.sku === sku && quantity > 0);

/** What there is to know of an item now. */
function knownNow(bill: BasketFacts, sku: Sku): Known {
  const line = lineOf(bill, sku);
  if (line === undefined) return OFF_THE_BILL;
  const { quantity, linePricePaise, discountPaise } = line;
  return { quantity, linePricePaise, discountPaise };
}

const withItem = (before: Picture, sku: Sku, known: Known): Picture => ({
  ...before,
  items: new Map([...before.items, [sku, known]]),
});

const TOTAL = /\bcurrent total is\b/u;
const NOTHING_YET = /^Nothing is scanned yet\./u;
/** Goes before the total of an empty bill. */
const NO_ITEMS = /^No items are on the bill\.$/u;
const OFFER = /\bhas an offer of\b/u;
const OFF = /\btaken off your bill\.$/u;
const ASKS_THE_CASHIER = /\bAsk the cashier to\b/u;

/** The items whose offer the words tell. */
const offersIn = (words: string): Sku[] =>
  sentencesOf(words)
    .filter((sentence) => OFFER.test(sentence))
    .flatMap(namedIn);

const withOffers = (before: Picture, words: string): Picture => ({
  ...before,
  offers: new Set([...before.offers, ...offersIn(words)]),
});

/**
 * A line of the reading in two: what it says of items, and the total with the offers. Only what the
 * shopper asked to hear that they were not told yet has both.
 */
function partsOf(words: string): { readonly ofItems: string; readonly ofTotal: string } {
  if (NOTHING_YET.test(words)) return { ofItems: '', ofTotal: words };
  const sentences = sentencesOf(words);
  const from = sentences.findIndex((sentence) => TOTAL.test(sentence) || NO_ITEMS.test(sentence));
  if (from === -1) return { ofItems: words, ofTotal: '' };
  return { ofItems: sentences.slice(0, from).join(' '), ofTotal: sentences.slice(from).join(' ') };
}

/** What a line of the reading tells of the bill as it is now, by its words alone. */
function toldByReading(words: string, bill: BasketFacts): Tells {
  if (words === HOW_TO_CHANGE) return (before) => before;
  const { ofItems, ofTotal } = partsOf(words);
  const named = namedIn(ofItems);
  return (start) => {
    const now = named.reduce((so, sku) => withItem(so, sku, knownNow(bill, sku)), start);
    return ofTotal === '' ? now : { ...withOffers(now, ofTotal), totalPaise: bill.totalPaise };
  };
}

/**
 * What is known of an item that a line names as one on the bill, before the line says more of it: of
 * one that nothing was heard of, or that it was taken off, no more than that it is on the bill.
 */
function namedAsOnBill({ items }: Picture, sku: Sku): Known {
  const known = items.get(sku);
  return known === undefined || known.quantity === 0 ? NOT_KNOWN : known;
}

/** The question of a request: that the item it names is on the bill. */
function toldByQuestion(words: string): Tells {
  const named = ASKS_THE_CASHIER.test(words) ? namedIn(words) : [];
  return (before) =>
    named.reduce((now, sku) => withItem(now, sku, namedAsOnBill(now, sku)), before);
}

/**
 * What any other line tells: the facts that it states, and no more. An outcome, a correction or an
 * alert is the one announcement of a write, and the price of a line follows from its count and its
 * discount: someone who knew the price before, and knows both, is not to be told the new price apart.
 */
function toldByOther({ priority, words, states }: ReadingLine, bill: BasketFacts): Tells {
  const held = [...bill.lines, ...bill.removed];
  const named = namedIn(words);
  return (start) => {
    let now = withOffers(start, words);
    const about = new Set<Sku>();
    for (const { field, lineId, unnamed } of states) {
      if (unnamed === true) continue;
      if (field === 'total') now = { ...now, totalPaise: bill.totalPaise };
      if (field === 'discount' && lineId === undefined) {
        // All discounts were told. So whoever takes an item to be on the bill knows that it has none,
        // or which.
        const taken = [...now.items].filter(([, { quantity }]) => quantity !== 0);
        for (const sku of new Set([...taken.map(([one]) => one), ...named])) {
          if (lineOf(bill, sku) === undefined) continue;
          const { discountPaise } = knownNow(bill, sku);
          now = withItem(now, sku, { ...namedAsOnBill(now, sku), discountPaise });
        }
      }
      const sku = held.find((line) => line.lineId === lineId)?.item.sku;
      if (sku === undefined) continue;
      about.add(sku);
      const is = knownNow(bill, sku);
      const { linePricePaise, ...before } = namedAsOnBill(now, sku);
      const quantity = field === 'quantity' ? is.quantity : before.quantity;
      const discountPaise = field === 'discount' ? is.discountPaise : before.discountPaise;
      const whole = is.quantity === 0 || field === 'linePrice';
      now = withItem(now, sku, whole ? is : { quantity, linePricePaise, discountPaise });
    }
    for (const sku of priority === 'answer' ? [] : about) {
      const is = knownNow(bill, sku);
      const known = now.items.get(sku) ?? NOT_KNOWN;
      const both = known.quantity === is.quantity && known.discountPaise === is.discountPaise;
      if (both && known.linePricePaise !== null) now = withItem(now, sku, is);
    }
    return now;
  };
}

/* ------------------------------------------------------------------------------------------ *
 * The shopper
 * ------------------------------------------------------------------------------------------ */

/** One line that the call sent, and what became of it. */
interface Said {
  /** Null for what the shopper is taken to know without a line. */
  readonly line: SentLine | null;
  readonly tells: Tells;
  /** When it is over by the time that the call allows for it, behind the lines before it. */
  readonly overBy: number;
  /** It was played to its end. */
  heard: boolean;
  /** It was reported as cut off or lost while, for all the call knew, it was still being said. */
  missed: boolean;
}

/** Everything that the call has said, and what became of each line. */
export interface Shopper {
  /** The socket took a line, worded from this bill; `stated` is null for one that states nothing. */
  isTold(line: SentLine, bill: BasketView, stated: ReadingLine | null): void;
  hears(line: SentLine): void;
  /** These lines are reported as cut off or lost now. Gives those of them that may have been. */
  misses(lines: readonly SentLine[], now: number): readonly SentLine[];
  /** The shopper wants no more read out, and is taken to know the items as they are now. */
  declines(bill: BasketFacts, now: number): void;
  /** What was heard of the bill. */
  knows(): Picture;
  /**
   * What the shopper may know now, for all that the call can tell: from every line that was not cut
   * off, and then from one of the others beside them, as it may have been heard all the same. `heard`:
   * without what the shopper is taken to know because they declined to hear it.
   */
  mayKnow(heard: boolean): MayKnow;
}

type MayKnow = readonly [surely: Picture, ...perhaps: Picture[]];

function createShopper(): Shopper {
  const said: Said[] = [];
  const pictureOf = (counts: (one: Said) => boolean): Picture =>
    said.filter(counts).reduce((picture, { tells }) => tells(picture), NOTHING_KNOWN);

  return {
    isTold(line, bill, stated) {
      const tells = ((): Tells => {
        if (!bill.available) return (before) => before;
        if (line.priority === 'reading') return toldByReading(line.text, bill);
        return stated === null ? toldByQuestion(line.text) : toldByOther(stated, bill);
      })();
      const from = said.findLast(({ missed }) => !missed)?.overBy ?? line.at;
      const overBy = Math.max(from, line.at) + estimatedSpeakingMs(line.text);
      said.push({ line, tells, overBy, heard: false, missed: false });
    },
    hears(line) {
      for (const one of said) if (one.line === line) one.heard = true;
    },
    misses(lines, now) {
      const may = said.filter(
        ({ line, overBy }) => line !== null && lines.includes(line) && overBy > now,
      );
      for (const one of may) one.missed = true;
      return may.flatMap(({ line }) => line ?? []);
    },
    declines(bill, now) {
      const tells: Tells = (before) => {
        const all = new Set([...before.items.keys(), ...bill.lines.map(({ item }) => item.sku)]);
        return [...all].reduce((so, sku) => withItem(so, sku, knownNow(bill, sku)), before);
      };
      said.push({ line: null, tells, overBy: now, heard: true, missed: false });
    },
    knows: () => pictureOf(({ heard }) => heard),
    mayKnow(heard) {
      const counts = ({ line, missed }: Said): boolean => !missed && !(heard && line === null);
      return [
        pictureOf(counts),
        ...said
          .filter(({ missed }) => missed)
          .map((one) => pictureOf((other) => other === one || counts(other))),
      ];
    },
  };
}

const isSame = (one: Known | undefined, other: Known): boolean =>
  one?.quantity === other.quantity &&
  one.linePricePaise === other.linePricePaise &&
  one.discountPaise === other.discountPaise;

/**
 * What is wrong with the words of a line of the reading, by the bill and by what the shopper may know.
 * Whatever is told again has to be news in at least one of those cases, but for the total that ends
 * what the shopper `askedFor`.
 */
function faultsIn(words: string, bill: BasketFacts, mayKnow: MayKnow, askedFor: boolean): string[] {
  const [surely] = mayKnow;
  if (words === HOW_TO_CHANGE) {
    return [
      ...(bill.lines.some(({ quantity }) => quantity > 0) ? [] : ['there is nothing to ask about']),
      ...(bill.state === 'READY' ? ['nothing more is scanned'] : []),
      ...(surely.totalPaise === null ? ['no total was told before it'] : []),
    ];
  }
  const { ofItems, ofTotal } = partsOf(words);
  return [
    ...(ofTotal === '' ? [] : faultsInTotal(ofTotal, bill, mayKnow, askedFor)),
    ...(ofItems === '' || (askedFor && ofItems === NOTHING_NEW)
      ? []
      : faultsInItems(ofItems, bill, mayKnow)),
  ];
}

function faultsInTotal(
  words: string,
  bill: BasketFacts,
  mayKnow: MayKnow,
  askedFor: boolean,
): string[] {
  const spoken = words.toLowerCase();
  const offers = offersIn(words);
  const [surely] = mayKnow;
  const offersAgain = offers
    .filter((sku) => surely.offers.has(sku))
    .map((sku) => `the offer for ${sku} was told`);
  if (NOTHING_YET.test(words)) {
    return bill.lines.length === 0 && surely.totalPaise === null ? [] : ['something was scanned'];
  }
  const amount = moneyInWords(bill.totalPaise) ?? 'no amount';
  const again = !askedFor && mayKnow.every(({ totalPaise }) => totalPaise === bill.totalPaise);
  return [
    ...offersAgain,
    ...(spoken.includes(`total is ${amount}.`) ? [] : ['not the total of the bill']),
    ...(again && offers.length === 0 ? ['the total was told'] : []),
  ];
}

function faultsInItems(words: string, bill: BasketFacts, mayKnow: MayKnow): string[] {
  const spoken = words.toLowerCase();
  const offersAgain = offersIn(words).map((sku) => `the offer for ${sku} without the total`);
  const named = namedIn(words);
  const ofItems = named.flatMap((sku): string[] => {
    const again = mayKnow.every(({ items }) => isSame(items.get(sku), knownNow(bill, sku)));
    const line = lineOf(bill, sku);
    if (line === undefined) {
      return [
        ...(again ? [`${sku} was told to be off the bill`] : []),
        ...(mayKnow.some(({ items }) => items.has(sku)) ? [] : [`nobody has heard of ${sku}`]),
        ...(OFF.test(words) ? [] : [`${sku} is off the bill`]),
      ];
    }
    const amount = moneyInWords(line.linePricePaise) ?? 'no amount';
    const units = line.quantity === 1 ? '' : (unitsOf(line.item, line.quantity) ?? 'no count');
    return [
      ...(again ? [`${sku} was told as it is`] : []),
      ...(spoken.includes(amount) ? [] : [`not the price of ${sku}`]),
      ...(spoken.includes(units) ? [] : [`not the count of ${sku}`]),
    ];
  });
  const many = named.length === 0 || named.length > 4 ? [`${String(named.length)} items`] : [];
  return [...offersAgain, ...many, ...ofItems];
}

/* ------------------------------------------------------------------------------------------ *
 * The call between the two
 * ------------------------------------------------------------------------------------------ */

export interface WalkedCallOptions extends Pick<ReadingCallOptions, 'mode' | 'lines' | 'toScan'> {
  readonly tracker: NonNullable<ReadingCallOptions['tracker']>;
  /** How long a line plays, as a share of the time that the call allows for it. */
  readonly pace: number;
}

export interface WalkedCall {
  readonly call: CallThatReads;
  readonly resolver: WordsResolver;
  readonly phone: PhoneLine;
  readonly shopper: Shopper;
  /** Everything that happened, in order, for whoever has to find out why a walk failed. */
  readonly story: readonly string[];
  /** What was wrong with lines of the reading, as each was sent. */
  readonly faults: readonly string[];
  /** The lines that were cut off or lost, for all the call knew. */
  readonly missed: readonly SentLine[];
  /** Adds to the story. */
  readonly note: (what: string) => void;
  menuOpen(): boolean;
  /** The caller says or presses something now. The reading has to wait after it. */
  callerActs(how: 'voice' | 'key'): void;
  /** The socket will fail for the next line of the reading. */
  readonly losesNextReading: () => void;
  /** How many lines of the reading the socket has failed for. */
  lostToSocket(): number;
}

/** A call as it reaches its bill, with the phone line and the shopper who listens to it. */
export async function walkedCall(options: WalkedCallOptions): Promise<WalkedCall> {
  const { pace, tracker, ...rest } = options;
  const resolver = wordsResolver();
  const shopper = createShopper();
  const story: string[] = [];
  const faults: string[] = [];
  const missed: SentLine[] = [];
  /** Sent before the phone line is there. */
  const early: SentLine[] = [];

  let billNow = (): BasketView => ({ available: false, reason: 'notLinked' });
  let clockNow = (): number => 0;
  let quietMs = 0;
  let phone: PhoneLine | null = null;
  let reader: ReadingCall | null = null;
  let level: ReadingLevel = 'items';
  let callerAt: number | null = null;
  /** The shopper asked for what they were not told yet, and the total that ends it was not sent. */
  let askedFor = false;
  /** The line that ended it: cut off, it has told nothing, and is still to be said. */
  let endedBy: SentLine | null = null;
  let toldHow = 0;
  let fails = false;
  let failed = 0;
  /** The line that was rendered last, until the socket takes it, with what stands for it then. */
  let rendered: ReadingLine | null = null;
  let place: ReadingPlace | null = null;
  const lineAt = new Map<ReadingPlace, SentLine>();

  const note = (what: string): void => {
    story.push(`${String(clockNow())} ${what}`);
  };

  /** What should have held this line of the reading, whatever it says. */
  const heldBy = (line: SentLine, bill: BasketView): string[] => [
    ...(bill.available ? [] : ['the bill is not known']),
    ...(line.pending ? ['a question waits for its yes'] : []),
    ...((phone?.waiting() ?? 0) > 0 ? ['something else is being said'] : []),
    ...(reader?.menuOpen() === true ? ['the keypad menu is open'] : []),
    ...(callerAt !== null && line.at < callerAt + quietMs ? ['the caller was heard just now'] : []),
    ...(!askedFor && (level === 'nothing' || (level === 'totals' && !TOTAL.test(line.text)))
      ? [`the shopper wants ${level}`]
      : []),
    ...(line.text === HOW_TO_CHANGE && toldHow > 0 ? ['how to hear less was told'] : []),
  ];

  /** Whether this line is the last one of what the shopper asked for. */
  const endsIt = ({ priority, text }: SentLine, bill: BasketView): boolean => {
    if (!bill.available) return priority === 'answer';
    if (priority === 'reading') return TOTAL.test(text);
    const { ofItems, ofTotal } = partsOf(text);
    const own = ofItems !== '' || offersIn(ofTotal).length > 0 || bill.lines.length === 0;
    return priority === 'answer' && ofTotal !== '' && own;
  };

  const call = await callThatReads({
    ...rest,
    tracker,
    catalog: CATALOG,
    sendThrows: () => {
      if (!fails || rendered?.priority !== 'reading') return false;
      fails = false;
      failed += 1;
      note(`the socket fails for: ${rendered.words}`);
      return true;
    },
    parts: (real, { facades, clock, config }) => {
      const { reading } = real;
      if (reading === undefined) throw new Error('The call was built without a reading.');
      billNow = () => facades.query.view();
      clockNow = () => clock.now();
      quietMs = config.timing.alertQuietMs;
      return {
        ...real,
        resolver,
        reading: {
          ...reading,
          start(next) {
            reader = next;
            reading.start(next);
          },
          setLevel(next, session) {
            level = next;
            askedFor = false;
            endedBy = null;
            note(`level ${next}`);
            reading.setLevel(next, session);
          },
          sayWhatIsLeft(session) {
            askedFor = true;
            note('asks what was not told');
            return reading.sayWhatIsLeft(session);
          },
          said(line) {
            rendered = line;
            reading.said(line);
          },
          sent(words) {
            place = reading.sent(words);
            return place;
          },
          cut(places, by) {
            const lines = shopper.misses(
              places.flatMap((cut) => lineAt.get(cut) ?? []),
              clockNow(),
            );
            missed.push(...lines);
            if (endedBy !== null && lines.includes(endedBy)) askedFor = true;
            note(`cut off by ${by}: ${lines.map(({ text }) => text).join(' | ')}`);
            reading.cut(places, by);
          },
          restDeclined() {
            const bill = billNow();
            if (bill.available) {
              shopper.declines(bill, clockNow());
              askedFor = false;
              endedBy = null;
            }
            note('the shopper wants no more of it');
            reading.restDeclined();
          },
        },
      };
    },
    onLine(line) {
      const bill = billNow();
      const stated = rendered?.words === line.text ? rendered : null;
      rendered = null;
      if (place !== null) lineAt.set(place, line);
      place = null;
      note(`${line.priority}: ${line.text}`);
      if (line.priority === 'reading') {
        const wrong = [
          ...heldBy(line, bill),
          ...(bill.available ? faultsIn(line.text, bill, shopper.mayKnow(askedFor), askedFor) : []),
        ];
        if (line.text === HOW_TO_CHANGE) toldHow += 1;
        for (const fault of wrong) {
          faults.push(`${fault}: ${line.text}`);
          note(`WRONG: ${fault}`);
        }
      }
      if (askedFor && endsIt(line, bill)) {
        askedFor = false;
        endedBy = line;
      }
      shopper.isTold(line, bill, stated);
      if (phone === null) early.push(line);
      else phone.sent(line);
    },
  });

  const { h } = call;
  const played = createPhoneLine({
    scheduler: h.scheduler,
    pace,
    hear: (...wires) => {
      call.hear(...wires);
    },
    finished(line) {
      note(`heard: ${line.text}`);
      shopper.hears(line);
      if (tracker === 'scripted') h.tracker.finish(line.id);
    },
    cutOff(lines) {
      if (tracker === 'scripted') for (const { id } of lines) h.tracker.interrupt(id);
    },
  });
  // No time has passed since the key that brought the call to its bill, which cut the welcome off.
  const since = call.fresh().length;
  phone = played;
  for (const line of early.slice(early.length - since)) played.sent(line);

  return {
    call,
    resolver,
    phone: played,
    shopper,
    story,
    faults,
    missed,
    note,
    menuOpen: () => reader?.menuOpen() === true,
    callerActs(how) {
      if (how === 'key' || !h.callSession.paused()) callerAt = h.scheduler.now();
    },
    losesNextReading() {
      fails = true;
    },
    lostToSocket: () => failed,
  };
}

/* ------------------------------------------------------------------------------------------ *
 * What is to be known in the end
 * ------------------------------------------------------------------------------------------ */

/** What there is to know of the bill, or what is known of it, to compare. */
export interface Report {
  readonly items: Readonly<Record<string, Known>>;
  readonly totalPaise: number | null;
  /** The items on the bill that the store has an offer for which was not told. */
  readonly offersNotTold: readonly Sku[];
}

/**
 * What the shopper knows beside what there is to know, of every item that either of them has. Of an
 * empty bill there is nothing to know for a shopper who has heard of nothing on it, and of no total.
 */
export function reportsOf(
  knows: Picture,
  bill: BasketFacts,
): { readonly knows: Report; readonly bill: Report } {
  const onBill = bill.lines.filter(({ quantity }) => quantity > 0);
  const all = [...new Set([...onBill.map(({ item }) => item.sku), ...knows.items.keys()])].sort();
  const waiting = onBill.filter((line) => offerOn(bill, line).kind === 'waiting');
  return {
    knows: {
      items: Object.fromEntries(all.map((sku) => [sku, knows.items.get(sku) ?? NOT_KNOWN])),
      totalPaise: knows.totalPaise,
      offersNotTold: waiting.map(({ item }) => item.sku).filter((sku) => !knows.offers.has(sku)),
    },
    bill: {
      items: Object.fromEntries(all.map((sku) => [sku, knownNow(bill, sku)])),
      totalPaise: all.length === 0 && knows.totalPaise === null ? null : bill.totalPaise,
      offersNotTold: [],
    },
  };
}
