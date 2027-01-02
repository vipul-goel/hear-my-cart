import type { ReadingLevel } from '@hear-my-cart/contracts';

import type { BasketView, SpokenItem } from '../../../services/facade.js';
import type { CallMode } from '../types.js';

/*
 * What the caller can say now, with nothing waiting for an answer (docs/FEATURES.md, F03 and section
 * 6.8): the help asked for in speech, and what the call says it can do when it cannot help with a
 * request. Both are put together from the state of the bill as the line is sent.
 *
 * Help is a list of entries (`HELP_ENTRIES`). Each says whether it is possible now, and its words. The
 * entries that are possible are said in the order of the list, at most three sentences of them, and
 * then how to hear the keys. So a new thing to say is one more entry, and nothing that cannot be done
 * now is offered: no change while a request is open, no example with an item that is not on the bill
 * now, no amount the store's data does not back, and nothing about the bill while it cannot be checked.
 * No entry names a key, and none asks something that a yes could be said to.
 *
 * Where these leave room, help also says that the cashier can be asked to add an item, or for help
 * (`ASK_TO_ADD_OR_FOR_HELP`): never while a request is open or the checkout is closed.
 *
 * On a call that reads its bill aloud, help also says how to hear less of it, or every item again
 * (`READING`), and in a solo demo how the demo is ended (`FINISHED`, `FINISHED_LATER`). Three sentences
 * do not always hold both. While the simulated cashier still has items to scan, the reading comes
 * first: whoever does not want it has to be able to stop it at once. Once its list is done, the end
 * comes first, since a caller who never asks for a change may hear of it nowhere else. Once the basket
 * is marked ready, nothing more is scanned, so the reading is left out.
 */

/** Ends every help asked for in speech. It names no key. */
export const TO_HEAR_THE_KEYS = 'To hear the keys, say, which keys.';

/** What help goes by, read as the line is sent. */
export interface HelpState {
  readonly view: BasketView;
  readonly mode: CallMode | null;
  /** True while a request of the call is open: no other can be made then. */
  readonly requestOpen: boolean;
  /** How much of the bill the call reads aloud by itself; null or left out when it never does. */
  readonly reads?: ReadingLevel | null;
  /** True while the simulated cashier of a solo demo still has items to scan. */
  readonly moreToScan?: boolean;
}

/** One thing that help can say. */
export interface HelpEntry {
  readonly possible: (state: HelpState) => boolean;
  /** One or two whole sentences. Asked only when the entry is possible. */
  readonly words: (state: HelpState) => string;
}

/** How many sentences help says before the one about the keys. */
const SENTENCES_AT_MOST = 3;

const itemsOn = ({ view }: HelpState): readonly SpokenItem[] =>
  view.available ? view.lines.filter(({ quantity }) => quantity > 0).map(({ item }) => item) : [];

const checkoutOpen = ({ view }: HelpState): boolean => view.available && view.state !== 'CLOSED';

/** A change can be asked for: the draft facade refuses one in every other case. */
const takesChanges = (state: HelpState): boolean =>
  checkoutOpen(state) && !state.requestOpen && itemsOn(state).length > 0;

const wordsIn = (name: string): number => name.split(/\s+/u).length;

/**
 * Two items for the examples, or one when no other is on the bill: those with the shortest names,
 * which are the easiest to hear and to say, in the order of the bill.
 */
function exampleNames(state: HelpState): readonly string[] {
  const names = new Set(itemsOn(state).map(({ spokenName }) => spokenName.trim()));
  names.delete('');
  return [...names].sort((one, other) => wordsIn(one) - wordsIn(other)).slice(0, 2);
}

/** The bill cannot be checked: that, and what can be asked all the same. */
const UNCHECKED: HelpEntry = {
  possible: ({ view }) => !view.available,
  words: ({ requestOpen }) =>
    requestOpen
      ? 'I cannot check the bill right now. You can still ask how your request stands.'
      : 'I cannot check the bill right now. Please ask again in a little while.',
};

/** Nothing is on the bill. "Yet" is left out once something was taken off it. */
const NO_ITEMS: HelpEntry = {
  possible: (state) => state.view.available && itemsOn(state).length === 0,
  words: (state) => {
    const { view, requestOpen } = state;
    const never = view.available && view.removed.length === 0;
    const none = `No items are on your bill ${never ? 'yet' : 'now'}.`;
    if (!checkoutOpen(state)) return none;
    return `${none} Once one is scanned, you can ask about it${requestOpen ? '' : ' or ask for a change'}.`;
  },
};

/** Questions about the bill. The example asks for an amount only when the store's data backs one. */
const QUESTIONS: HelpEntry = {
  possible: (state) => itemsOn(state).length > 0,
  words: (state) => {
    const { view } = state;
    const [name] = exampleNames(state);
    const priced = view.available && view.pricesComplete && view.discountsComplete;
    const example =
      name === undefined
        ? ''
        : ` for example, ${priced ? `how much is the ${name}` : `is the ${name} on my bill`},`;
    return `You can ask about any item,${example} or say, read the whole bill.`;
  },
};

/** A change, with another item than the question when there is one. */
const CHANGE: HelpEntry = {
  possible: takesChanges,
  words: (state) => {
    const name = exampleNames(state).at(-1);
    const example = name === undefined ? '' : `, for example, remove the ${name}`;
    return `You can also ask the cashier for a change${example}.`;
  },
};

/** The status, in place of a change while a request is open. */
const STATUS: HelpEntry = {
  possible: ({ view, requestOpen }) => view.available && requestOpen,
  words: () => 'You can also ask how your request stands.',
};

/** How to hear less of the bill, or every item again, while there is more to be scanned. */
const READING: HelpEntry = {
  possible: (state) =>
    (state.reads ?? null) !== null &&
    checkoutOpen(state) &&
    !(state.view.available && state.view.state === 'READY'),
  words: ({ reads }) =>
    reads === 'items'
      ? 'To hear less, say, only totals, or, stop reading.'
      : 'To hear every item again, say, read every item.',
};

/** A solo demo can be ended. It cannot be while a request is open. */
const canFinish = (state: HelpState): boolean =>
  state.mode === 'solo' && checkoutOpen(state) && !state.requestOpen;
const TO_FINISH = "When you are done, say, I'm finished.";

/** How a solo demo is ended, once nothing more is scanned: before the reading. */
const FINISHED: HelpEntry = {
  possible: (state) => canFinish(state) && state.moreToScan !== true,
  words: () => TO_FINISH,
};

/** The same while more is to be scanned: after the reading, so only where there is room. */
const FINISHED_LATER: HelpEntry = {
  possible: (state) => canFinish(state) && state.moreToScan === true,
  words: () => TO_FINISH,
};

/**
 * What else the cashier can be asked for: an item of the store to be added, and help. It needs no item
 * on the bill. It is the last entry, so it is said only where the others leave room for it.
 */
export const ASK_TO_ADD_OR_FOR_HELP = 'You can also ask the cashier to add an item, or for help.';
const CASHIER: HelpEntry = {
  possible: (state) => checkoutOpen(state) && !state.requestOpen,
  words: () => ASK_TO_ADD_OR_FOR_HELP,
};

/** What help says, in this order. */
export const HELP_ENTRIES: readonly HelpEntry[] = Object.freeze([
  UNCHECKED,
  NO_ITEMS,
  QUESTIONS,
  CHANGE,
  STATUS,
  FINISHED,
  READING,
  FINISHED_LATER,
  CASHIER,
]);

const sentencesIn = (words: string): number => words.match(/[.?!](?=\s|$)/gu)?.length ?? 0;

/**
 * Help asked for in speech with nothing waiting: the entries that are possible now, in order, as long
 * as they come to three sentences at most, and then how to hear the keys. An entry that would make it
 * longer is left out.
 */
export function spokenHelpText(
  state: HelpState,
  entries: readonly HelpEntry[] = HELP_ENTRIES,
): string {
  const said: string[] = [];
  let sentences = 0;
  for (const entry of entries) {
    if (!entry.possible(state)) continue;
    const words = entry.words(state);
    if (sentences + sentencesIn(words) > SENTENCES_AT_MOST) continue;
    sentences += sentencesIn(words);
    said.push(words);
  }
  return [...said, TO_HEAR_THE_KEYS].join(' ');
}

/**
 * What the call can do now, in one sentence, for a caller whose request it cannot help with: "I can
 * tell you what is on your bill, the prices and the discounts, and ask the cashier for a change."
 * While a request is open it ends with "and how your request stands." in place of the change. It
 * leaves out what cannot be told or done now. Null while the bill cannot be checked.
 */
export function canDoNow(state: HelpState): string | null {
  const { view, requestOpen } = state;
  if (!view.available) return null;
  const more: string[] = [];
  if (itemsOn(state).length > 0) {
    if (view.pricesComplete) more.push('the prices');
    if (view.discountsComplete) more.push('the discounts');
  }
  const [first, second] = more;
  const told =
    first === undefined
      ? 'what is on your bill'
      : second === undefined
        ? `what is on your bill and ${first}`
        : `what is on your bill, ${first} and ${second}`;
  const last = requestOpen
    ? ', and how your request stands'
    : takesChanges(state)
      ? ', and ask the cashier for a change'
      : '';
  return `I can tell you ${told}${last}.`;
}
