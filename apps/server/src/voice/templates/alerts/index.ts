/**
 * The words of the opt-in alerts and the watch (docs/FEATURES.md, F03 and section 6.1).
 *
 * Rules the words keep:
 * - Every fact comes from the view they are given, read when the words are rendered, so an
 *   announcement that waited speaks the latest state. Names, units and counts are the view's;
 *   nothing the caller or the model said is ever spoken.
 * - Neutral: they state what the register shows ("Two packets of instant coffee are on the
 *   register.") and never diagnose a duplicate or a mistake.
 * - Counts and amounts are said in words. A discount amount, and that a line no longer has a
 *   discount, are said only when the store declares its discount data complete.
 * - Short: one or two sentences, except where a list of items is asked for.
 * - When the view cannot back a fact, an announcement says nothing at all (an empty string, which
 *   the speech queue drops) rather than a guess.
 */
import type { LineId } from '@hear-my-cart/contracts';
import { isPaise } from '@hear-my-cart/domain/money';

import type { BasketFacts, BasketView, LineFacts, SpokenItem } from '../../../services/facade.js';
import { countInWords } from '../../dialog/resolve/spoken.js';
import { amountInWords } from '../amount.js';

/* ------------------------------------------------------------------------------------------ *
 * Pieces
 * ------------------------------------------------------------------------------------------ */

function capitalized(text: string): string {
  return text.charAt(0).toLocaleUpperCase('en') + text.slice(1);
}

/** The item's spoken name, as it stands inside a sentence. */
function nameOf(item: SpokenItem): string {
  const spoken = item.spokenName.trim();
  return spoken === '' ? 'this item' : spoken;
}

/** "two packets of instant coffee"; null when the quantity cannot be said. */
function unitsOf(line: LineFacts): string | null {
  const count = countInWords(line.quantity);
  if (count === null) return null;
  const unit = line.quantity === 1 ? line.item.unit : line.item.unitPlural;
  return `${count} ${unit} of ${nameOf(line.item)}`;
}

/** "a", "a and b", "a, b and c". */
function listed(phrases: readonly string[]): string {
  if (phrases.length <= 1) return phrases[0] ?? '';
  return `${phrases.slice(0, -1).join(', ')} and ${phrases.at(-1) ?? ''}`;
}

/** The line with this ID in the view, on the bill or removed from it. */
function lineIn(view: BasketFacts, lineId: LineId): LineFacts | undefined {
  return (
    view.lines.find((line) => line.lineId === lineId) ??
    view.removed.find((line) => line.lineId === lineId)
  );
}

/* ------------------------------------------------------------------------------------------ *
 * What one line shows
 * ------------------------------------------------------------------------------------------ */

/**
 * "Two packets of instant coffee are on the register." or "One packet of instant coffee is on the
 * register." Never a diagnosis of a repeat.
 */
export function onRegister(line: LineFacts): string {
  const units = unitsOf(line);
  if (units === null) return `${capitalized(nameOf(line.item))} was updated.`;
  return `${capitalized(units)} ${line.quantity === 1 ? 'is' : 'are'} on the register.`;
}

/** "Instant coffee is no longer on the bill." */
export function offTheBill(item: SpokenItem): string {
  return `${capitalized(nameOf(item))} is no longer on the bill.`;
}

/**
 * The line's discount as it stands: "Rice now has a discount of forty rupees." or "Rice no longer
 * has a discount." Without complete discount data no amount and no absence is claimed: "The
 * discount on rice changed."
 */
export function discountNow(view: BasketFacts, line: LineFacts): string {
  const name = nameOf(line.item);
  const changed = `The discount on ${name} changed.`;
  if (!view.discountsComplete) return changed;
  if (line.discountPaise === 0) return `${capitalized(name)} no longer has a discount.`;
  if (!isPaise(line.discountPaise)) return changed;
  return `${capitalized(name)} now has a discount of ${amountInWords(line.discountPaise)}.`;
}

/** What an announcement about one line tells. */
export interface LineTells {
  /** How many the register shows, or that the line is no longer on the bill. */
  readonly quantity: boolean;
  /** The line's discount as it stands. */
  readonly discount: boolean;
  /** The line was the watched one, and its removal ended the watch. */
  readonly watchEnded: boolean;
}

/** Said after the removal of the watched line. */
const WATCH_ENDED = 'I have stopped following it.';

/**
 * One alert or watch announcement about one line, from the view as it is when it is said. A line
 * off the bill is told as that, whatever else was to be told. Empty when the view is unavailable,
 * does not hold the line (another basket), or there is nothing to tell.
 */
export function lineAnnouncement(view: BasketView, lineId: LineId, tells: LineTells): string {
  if (!view.available) return '';
  const line = lineIn(view, lineId);
  if (line === undefined) return '';
  if (line.quantity === 0) {
    const removed = offTheBill(line.item);
    return tells.watchEnded ? `${removed} ${WATCH_ENDED}` : removed;
  }
  const sentences: string[] = [];
  if (tells.quantity) sentences.push(onRegister(line));
  if (tells.discount) sentences.push(discountNow(view, line));
  return sentences.join(' ');
}

/* ------------------------------------------------------------------------------------------ *
 * Alert settings
 * ------------------------------------------------------------------------------------------ */

/** One kind of alert after a request to set it. */
export interface SettingChange {
  /** On or off now. */
  readonly on: boolean;
  /** False when it already was. */
  readonly changed: boolean;
}

function stateWord(on: boolean): string {
  return on ? 'on' : 'off';
}

function settingSentence(kinds: string, setting: SettingChange): string {
  return `${kinds} are ${setting.changed ? '' : 'already '}${stateWord(setting.on)}.`;
}

/**
 * The lines on the bill with two or more, as said when repeat alerts are turned on: "Two packets
 * of instant coffee are on the register." Null when there are none, or the view cannot say.
 */
export function repeatsPresent(view: BasketView): string | null {
  if (!view.available) return null;
  const phrases: string[] = [];
  for (const line of view.lines) {
    if (line.quantity < 2) continue;
    const units = unitsOf(line);
    if (units === null) return null;
    phrases.push(units);
  }
  if (phrases.length === 0) return null;
  return `${capitalized(listed(phrases))} are on the register.`;
}

/**
 * What a request to set alerts did: "Repeat alerts are on.", "Discount alerts are already off.",
 * "Repeat and discount alerts are on.", then `present`, the mention of quantities already present
 * when repeat alerts were just turned on.
 */
export function alertsChanged(
  change: { readonly repeats?: SettingChange; readonly discounts?: SettingChange },
  present: string | null,
): string {
  const { repeats, discounts } = change;
  const sentences: string[] = [];
  if (
    repeats !== undefined &&
    discounts !== undefined &&
    repeats.on === discounts.on &&
    repeats.changed === discounts.changed
  ) {
    sentences.push(settingSentence('Repeat and discount alerts', repeats));
  } else {
    if (repeats !== undefined) sentences.push(settingSentence('Repeat alerts', repeats));
    if (discounts !== undefined) sentences.push(settingSentence('Discount alerts', discounts));
  }
  if (present !== null) sentences.push(present);
  return sentences.join(' ');
}

/** Which alerts are on, and how to change them, for a request that named neither kind. */
export function alertsStatus(settings: {
  readonly repeats: boolean;
  readonly discounts: boolean;
}): string {
  const { repeats, discounts } = settings;
  const state =
    repeats === discounts
      ? `Repeat and discount alerts are ${stateWord(repeats)}.`
      : `Repeat alerts are ${stateWord(repeats)}, and discount alerts are ${stateWord(discounts)}.`;
  const example = !repeats
    ? 'turn on repeat alerts'
    : !discounts
      ? 'turn on discount alerts'
      : 'turn off repeat alerts';
  return `${state} To change them, say, for example, ${example}.`;
}

/* ------------------------------------------------------------------------------------------ *
 * The watch
 * ------------------------------------------------------------------------------------------ */

/**
 * The watch has started: "I am now following tea instead of instant coffee. I will tell you when it
 * changes."
 */
export function watching(item: SpokenItem, previous: SpokenItem | null): string {
  const instead = previous === null ? '' : ` instead of ${nameOf(previous)}`;
  return `I am now following ${nameOf(item)}${instead}. I will tell you when it changes.`;
}

/** The item asked about is the one already watched. */
export function alreadyWatching(item: SpokenItem): string {
  return `I am already following ${nameOf(item)}.`;
}

/** Why no watch was started; the watch, if any, is unchanged. */
export function cannotWatch(view: BasketView, lineId: LineId): string {
  if (!view.available) {
    return 'Current bill details are unavailable right now, so I cannot follow an item.';
  }
  const removed = view.removed.find((line) => line.lineId === lineId);
  if (removed !== undefined) {
    return `${capitalized(nameOf(removed.item))} is no longer on the bill, so I cannot follow it.`;
  }
  return 'That item is not on the bill, so I cannot follow it.';
}

/** "I have stopped following instant coffee." */
export function stoppedWatching(item: SpokenItem): string {
  return `I have stopped following ${nameOf(item)}.`;
}

/** A request to stop a watch when there is none. */
export function notWatching(): string {
  return 'I am not following any item.';
}
