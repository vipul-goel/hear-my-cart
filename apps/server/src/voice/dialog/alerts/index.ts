import type { Event, EventId, LineId, Version } from '@hear-my-cart/contracts';
import { isPaise } from '@hear-my-cart/domain/money';

import type {
  BasketFacts,
  BasketNotice,
  BasketView,
  LineFacts,
  Question,
  SpokenItem,
  Unsubscribe,
} from '../../../services/facade.js';
import type { FlowSession, Utterance, UtteranceId } from '../../session/types.js';
import {
  alertsChanged,
  alertsStatus,
  alreadyWatching,
  cannotWatch,
  lineAnnouncement,
  notWatching,
  repeatsPresent,
  scannedAgainAs,
  stoppedWatching,
  watching,
  type LineTells,
  type SettingChange,
} from '../../templates/alerts/index.js';
import { HEARD_ANYWAY, type ToldItem } from '../../templates/reading/index.js';
import { NOTHING_TOLD, keyOf, tellingStated, type Telling } from '../reading/ledger.js';
import { countInWords } from '../resolve/spoken.js';
import {
  lineChangeKey,
  type AlertSettings,
  type AlertsDialog,
  type CreateAlertsDialog,
} from '../types.js';

/*
 * Opt-in alerts and the one watched line (docs/FEATURES.md, F03 and sections 6.6 and 6.7).
 *
 * What the call says, and when:
 * - Nothing of its own while the call reads every item and every change of the bill by itself
 *   (`dialog/reading`), as it does unless the shopper has turned that down: each change is told once,
 *   there. What this dialog says then is its replies alone, and those about the alerts end by saying
 *   that every change is read anyway (`HEARD_ANYWAY`), so that "on" promises nothing more and "off"
 *   nothing less than the shopper hears. It follows the changes and the watch all
 *   the same, so that it goes on from the bill as it is when the shopper wants only totals, or
 *   nothing read. An announcement that waits as every item is read again is taken back.
 * - Nothing about a routine change unless the shopper opted in. Repeat and discount alerts start
 *   off and change only through `set`, which the conversation calls from speech, so they never
 *   change while speech is paused. A request outcome is never this dialog's: it is spoken whether
 *   alerts are on or off, and nothing here waits for it or holds it back.
 * - A repeat alert: a scan that brings a line to two or more, while repeat alerts are on. A
 *   discount alert: a line's discount appears or changes, while discount alerts are on. A watch
 *   announcement: any change to the one watched line. The words are neutral and come from the
 *   view when they are said (templates/alerts).
 * - One logical change, one announcement. Whatever matches a register write to a line (the watch,
 *   a repeat, a discount) gives one announcement, at the lowest priority (`alert`) and under the
 *   coalescing key of that write, `lineChangeKey(lineId, version)`. The outcome of a request about
 *   the same write is said under the same key at a higher priority, so the speech queue says the
 *   outcome alone.
 * - Fast updates: an announcement that is still waiting when a newer change of its line arrives is
 *   taken back (`speech.cancel`) and queued again under the newer write's key, with what both had
 *   to tell, so updates within the coalescing window give one announcement that tells the line as
 *   it stands. The speech queue holds each announcement for the coalescing window, which starts
 *   again with every newer change. An announcement that can no longer be taken back (said
 *   already, or given way to an outcome under its key) is left alone, and the newer change is told
 *   only for what it matches itself.
 * - A duplicate event gives nothing: the query facade never reports one, and this dialog drops an
 *   event whose ID it has already handled.
 * - In pause mode no optional alert is spoken: a change that arrives while speech is paused queues
 *   nothing, and takes back this dialog's waiting announcement about that line, whose words would
 *   now tell the change too. The state still follows every change: the removal of the watched line
 *   ends the watch, paused or not. The speech queue itself holds alerts while the caller speaks,
 *   for the quiet window after, and in pause mode.
 * - Turning a kind of alert off, stopping the watch or replacing it takes back what a waiting
 *   announcement had to tell for that reason; one with nothing left to tell is dropped.
 * - Not between a question and its yes. The speech queue holds an announcement back while a
 *   confirmation is pending, and says it once that is over (docs/FEATURES.md, section 6.5). That can
 *   take long, so an announcement that was held back leaves out what the caller knows by then, and
 *   says nothing when nothing is left (`whatIsLeft`). They know what the line showed before the
 *   change, or before the first one when several were put into one announcement, and what any line of
 *   the call has told of it since (`said`). So nothing is said either once the bill is back to what it
 *   was. That the watch has ended is told all the same. An announcement that was not held back tells
 *   the line as it stands, whatever was told meanwhile.
 *
 * The watch is one line, by line ID: a re-added item is a new line and is not watched. It ends
 * when the line is removed (said once), when it is stopped or replaced, and, without a word, when
 * the call's basket changes: the link ends, or a view of another basket no longer holds the line.
 * When a change of the watched line was missed while the view was unavailable, the view that comes
 * back tells it once. When the item is scanned again before its removal is said, the announcement
 * says that it was removed and added again, how many there are now, and that following stopped. The
 * last is left out when, as the announcement is said, the caller already follows the item's new
 * line: it would no longer be true.
 *
 * Nothing here calls the intent provider, and no log line holds an item, a quantity or an amount.
 */

/** How many event IDs are remembered, so that a duplicate gives nothing. */
const REMEMBERED_EVENTS = 1024;

type LineChangedEvent = Extract<Event, { readonly kind: 'lineChanged' }>;

/** What a line holds that an announcement can tell. */
interface LineState {
  readonly version: Version;
  readonly quantity: number;
  readonly discountPaise: number;
}

/** What a change of the watched line has to tell. */
interface WatchTells {
  readonly quantity: boolean;
  readonly discount: boolean;
}

/** Why an announcement about one line is made, reason by reason. */
interface Reasons {
  /** The watched line changed, and what of it to tell; null when the watch has no part. */
  readonly watch: WatchTells | null;
  /** A scan brought the line to two or more while repeat alerts were on. */
  readonly repeat: boolean;
  /** The line's discount appeared or changed while discount alerts were on. */
  readonly discount: boolean;
  /** The watched line was removed, which ended the watch. */
  readonly watchEnded: boolean;
}

/** What the caller is taken to know of the item of a line; a part that is null is not known. */
type Known = Pick<ToldItem, 'quantity' | 'discountPaise'>;

/**
 * What becomes of an announcement while it waits. It stays the same as the announcement is queued
 * again, for a newer change of its line or with less to tell.
 */
interface Course {
  known: Known;
  /** True once a confirmation has held it back. */
  held: boolean;
  /** True once it has its words, until a confirmation holds it back with them. */
  worded: boolean;
}

/** An announcement of this dialog that may still be waiting in the speech queue. */
interface Waiting {
  readonly id: UtteranceId;
  readonly lineId: LineId;
  /** The version of the write it is about: its coalescing key is that write's. */
  readonly version: Version;
  readonly reasons: Reasons;
  readonly course: Course;
}

/** The watched line, as this dialog last knew it. */
interface Watch {
  readonly lineId: LineId;
  readonly item: SpokenItem;
  known: LineState;
}

function isEmpty(reasons: Reasons): boolean {
  return reasons.watch === null && !reasons.repeat && !reasons.discount && !reasons.watchEnded;
}

function sameReasons(a: Reasons, b: Reasons): boolean {
  return (
    a.repeat === b.repeat &&
    a.discount === b.discount &&
    a.watchEnded === b.watchEnded &&
    a.watch?.quantity === b.watch?.quantity &&
    a.watch?.discount === b.watch?.discount
  );
}

/** What two announcements about one line had to tell, together. */
function merged(a: Reasons, b: Reasons): Reasons {
  const watch =
    a.watch === null
      ? b.watch
      : b.watch === null
        ? a.watch
        : {
            quantity: a.watch.quantity || b.watch.quantity,
            discount: a.watch.discount || b.watch.discount,
          };
  return {
    watch,
    repeat: a.repeat || b.repeat,
    discount: a.discount || b.discount,
    watchEnded: a.watchEnded || b.watchEnded,
  };
}

const withoutWatch = (reasons: Reasons): Reasons => ({ ...reasons, watch: null });
const withoutRepeat = (reasons: Reasons): Reasons => ({ ...reasons, repeat: false });
const withoutDiscount = (reasons: Reasons): Reasons => ({ ...reasons, discount: false });

/**
 * What an announcement made for these reasons tells. The end of the watch always tells the quantity
 * too: stopping or replacing a later watch takes back only what a watch still has to tell
 * (`withoutWatch`), and the watch of a removed line had already ended.
 */
function tellsOf(reasons: Reasons): LineTells {
  return {
    quantity: reasons.repeat || reasons.watchEnded || reasons.watch?.quantity === true,
    discount: reasons.discount || reasons.watch?.discount === true,
    watchEnded: reasons.watchEnded,
  };
}

/**
 * What a change of the watched line tells: a removal, a new quantity and a new discount, each as
 * it stands; a write that changed neither still tells the quantity.
 */
function watchTells(before: LineState, after: LineState): WatchTells {
  const removed = after.quantity === 0;
  const discountChanged = before.discountPaise !== after.discountPaise;
  return {
    quantity: removed || before.quantity !== after.quantity || !discountChanged,
    discount: !removed && discountChanged,
  };
}

function stateOf(line: LineState): LineState {
  return { version: line.version, quantity: line.quantity, discountPaise: line.discountPaise };
}

function lineIn(view: BasketFacts, lineId: LineId): LineFacts | undefined {
  return (
    view.lines.find((line) => line.lineId === lineId) ??
    view.removed.find((line) => line.lineId === lineId)
  );
}

const REPEATS: Question = Object.freeze({ field: 'repeats' });

/**
 * The questions about the bill that the words of an announcement (`lineAnnouncement`) answer, by
 * the template's own conditions. None for a quantity it cannot say, told as "Rice was updated.",
 * nor for a discount it cannot say, told as "The discount on rice changed.". When the line is off
 * the bill and its item was scanned again, the quantity said is the new line's, stated under the
 * line the announcement is about; that it was removed and added again states nothing by itself.
 */
function statedByAnnouncement(
  view: BasketView,
  lineId: LineId,
  tells: LineTells,
): readonly Question[] {
  if (!view.available) return [];
  const line = lineIn(view, lineId);
  if (line === undefined) return [];
  const quantity: Question = { field: 'quantity', lineId };
  if (line.quantity === 0) {
    const again = scannedAgainAs(view, line);
    // A line off the bill is told as that, whatever else there was to tell.
    if (again === undefined) return [quantity];
    return tells.quantity && countInWords(again.quantity) !== null ? [quantity] : [];
  }
  const stated: Question[] = [];
  if (tells.quantity && countInWords(line.quantity) !== null) stated.push(quantity);
  if (tells.discount && view.discountsComplete && isPaise(line.discountPaise)) {
    stated.push({ field: 'discount', lineId });
  }
  return stated;
}

/** The words of an announcement, and the questions about the bill that they answer. */
interface Announced {
  readonly text: string;
  readonly states: readonly Question[];
}

const NO_WORDS: Announced = Object.freeze({ text: '', states: Object.freeze([]) });

const announced = (view: BasketView, lineId: LineId, tells: LineTells): Announced => ({
  text: lineAnnouncement(view, lineId, tells),
  states: statedByAnnouncement(view, lineId, tells),
});

/**
 * The words of an announcement that a confirmation held back: without the quantity and the discount
 * that the caller knows, and none when nothing is left. An item that was taken off and scanned again
 * is told by its new line, so with the quantity and the discount they know of it nothing has changed
 * for them. That the watch ended is no fact of the bill, so it is always left.
 */
function whatIsLeft(view: BasketView, lineId: LineId, tells: LineTells, known: Known): Announced {
  const line = view.available ? lineIn(view, lineId) : undefined;
  if (!view.available || line === undefined) return announced(view, lineId, tells);
  const now = scannedAgainAs(view, line) ?? line;
  if (now.quantity === 0 && known.quantity === 0) {
    return tells.watchEnded ? { text: stoppedWatching(line.item), states: [] } : NO_WORDS;
  }
  const left: LineTells = {
    quantity: tells.quantity && now.quantity !== known.quantity,
    discount: tells.discount && now.discountPaise !== known.discountPaise,
    watchEnded: tells.watchEnded,
  };
  const nothing = !left.quantity && !left.discount && !left.watchEnded;
  // An item that is off the bill is told as that, whatever the announcement was for.
  return nothing && now.quantity !== 0 ? NO_WORDS : announced(view, lineId, left);
}

/** What the caller knows of an item once they have heard a line of the call that tells this. */
function learnt(item: SpokenItem, known: Known, telling: Telling): Known {
  const before = { item, ...known, linePricePaise: null, doubtful: [] };
  const told = telling({ ...NOTHING_TOLD, items: new Map([[keyOf(item), before]]) });
  return told.items.get(keyOf(item)) ?? known;
}

/** What the alerts dialog of a conversation is told beside its contract (`dialog/types.ts`). */
export interface AlertsTold {
  /**
   * A line of the call was rendered to words, whoever queued it, this dialog included. `states` gives
   * what the words state of the bill (`Utterance.states`); it is asked only while an announcement
   * waits. Takes notes alone: nothing is queued or taken back.
   */
  said(states: () => readonly Question[]): void;
}

export const createAlertsDialog: (
  ...given: Parameters<CreateAlertsDialog>
) => AlertsDialog & AlertsTold = (deps, reading) => {
  const { facades } = deps;

  /** True while the call reads every change of the bill by itself. */
  const readAloud = (): boolean => reading?.readsItems() === true;

  /** A reply about the alerts, with what is heard all the same as the reply is said. */
  const withReading = (words: string): string => (readAloud() ? `${words} ${HEARD_ANYWAY}` : words);

  let repeats = false;
  let discounts = false;
  let watched: Watch | null = null;
  let following: { session: FlowSession; readonly unsubscribe: Unsubscribe } | null = null;
  /** Event IDs already handled, oldest first. */
  const handled = new Set<EventId>();
  /** This dialog's latest announcement about each line, while it may still be waiting. */
  const waiting = new Map<LineId, Waiting>();

  const log = (fields: object, message: string): void => {
    try {
      deps.logger.error(fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  /**
   * A direct answer: the reply to a request about alerts or the watch. `states` says what its words
   * state of the bill (`Utterance.states`), for a reply that says so.
   */
  const answer = (
    session: FlowSession,
    render: () => string,
    states?: Utterance['states'],
  ): void => {
    session.speech.say({ priority: 'answer', render, ...(states === undefined ? {} : { states }) });
  };

  /** True when this line was removed, its item scanned again, and the watch is now on the new line. */
  const followedAgain = (view: BasketView, lineId: LineId): boolean => {
    if (watched === null || !view.available) return false;
    const line = lineIn(view, lineId);
    if (line === undefined || scannedAgainAs(view, line) === undefined) return false;
    return watched.item.sku === line.item.sku && watched.item.variant === line.item.variant;
  };

  /**
   * Queues one announcement about one write to a line, unless it has nothing to tell. That the
   * removal ended the watch is told by the watch as it is when the announcement is worded: not when
   * the item is followed again by then (`followedAgain`).
   */
  const announce = (
    session: FlowSession,
    lineId: LineId,
    version: Version,
    reasons: Reasons,
    course: Course,
  ): void => {
    if (isEmpty(reasons)) return;
    const tells = tellsOf(reasons);
    /** As the announcement was last worded. */
    let last = NO_WORDS;
    const id = session.speech.say({
      priority: 'alert',
      coalesceKey: lineChangeKey(lineId, version),
      render: () => {
        const view = facades.query.view();
        const now = { ...tells, watchEnded: tells.watchEnded && !followedAgain(view, lineId) };
        last = course.held
          ? whatIsLeft(view, lineId, now, course.known)
          : announced(view, lineId, now);
        course.worded = true;
        return last.text;
      },
      states: () => last.states,
      heldBack: () => {
        course.held = true;
        course.worded = false;
      },
      ...(course.held ? { heldBefore: true } : {}),
    });
    waiting.set(lineId, { id, lineId, version, reasons, course });
  };

  /**
   * Takes back this dialog's announcement about a line if it is still waiting, and gives it; null
   * when there is none, or it was said already, or it gave way to an outcome under its key.
   */
  const takeBack = (session: FlowSession, lineId: LineId): Waiting | null => {
    const entry = waiting.get(lineId);
    if (entry === undefined) return null;
    waiting.delete(lineId);
    return session.speech.cancel(entry.id) ? entry : null;
  };

  /**
   * Takes from every waiting announcement what `strip` removes, and queues it again under the same
   * key with what is left; one with nothing left is dropped.
   */
  const revise = (session: FlowSession, strip: (reasons: Reasons) => Reasons): void => {
    for (const entry of [...waiting.values()]) {
      const left = strip(entry.reasons);
      if (sameReasons(left, entry.reasons)) continue;
      if (takeBack(session, entry.lineId) === null) continue;
      announce(session, entry.lineId, entry.version, left, entry.course);
    }
  };

  /** Drops every waiting announcement of this dialog. */
  const dropWaiting = (session: FlowSession): void => {
    for (const entry of [...waiting.values()]) takeBack(session, entry.lineId);
    waiting.clear();
  };

  /** True the first time an event ID is seen. */
  const firstTime = (eventId: EventId): boolean => {
    if (handled.has(eventId)) return false;
    handled.add(eventId);
    if (handled.size > REMEMBERED_EVENTS) {
      const oldest = handled.values().next();
      if (oldest.done !== true) handled.delete(oldest.value);
    }
    return true;
  };

  /**
   * The watched line changed, at a version this dialog has not seen: what the watch has to tell,
   * and whether the change ended it. The watch follows the change, paused or not.
   */
  const followWatch = (
    after: LineState,
  ): { readonly tells: WatchTells | null; readonly ended: boolean } => {
    const current = watched;
    if (current === null || after.version <= current.known.version) {
      return { tells: null, ended: false };
    }
    const tells = watchTells(current.known, after);
    current.known = stateOf(after);
    const ended = after.quantity === 0;
    if (ended) watched = null;
    return { tells, ended };
  };

  /**
   * Queues what a change of a line has to tell, after anything still waiting about it. `before` is
   * how the line stood before the change, none of the item when there was no line.
   */
  const tell = (
    session: FlowSession,
    { lineId, version }: Pick<LineFacts, 'lineId' | 'version'>,
    reasons: Reasons,
    before: Known | null,
  ): void => {
    const prior = takeBack(session, lineId);
    // No optional alert is spoken in pause mode, and the waiting one would now tell this change.
    if (session.paused() || session.ended || readAloud()) return;
    if (prior !== null) {
      announce(session, lineId, version, merged(prior.reasons, reasons), prior.course);
      return;
    }
    const known = { quantity: before?.quantity ?? 0, discountPaise: before?.discountPaise ?? 0 };
    announce(session, lineId, version, reasons, { known, held: false, worded: false });
  };

  const lineChanged = (event: LineChangedEvent, session: FlowSession): void => {
    const { cause, before, after } = event.payload;
    const removed = after.quantity === 0;
    const discountChanged = before !== null && before.discountPaise !== after.discountPaise;
    const watch =
      watched?.lineId === after.lineId ? followWatch(after) : { tells: null, ended: false };
    const reasons: Reasons = {
      watch: watch.tells,
      repeat: repeats && cause === 'scan' && after.quantity >= 2,
      discount: discounts && !removed && discountChanged,
      watchEnded: watch.ended,
    };
    tell(session, after, reasons, before);
  };

  const availabilityChanged = (view: BasketView, session: FlowSession): void => {
    if (!view.available) {
      // The link ended or the call stopped following its basket: the watch ends with it.
      if (view.reason === 'notLinked') {
        watched = null;
        dropWaiting(session);
      }
      return;
    }
    // A waiting announcement about a line this basket does not hold can no longer be said.
    for (const entry of [...waiting.values()]) {
      if (lineIn(view, entry.lineId) === undefined) takeBack(session, entry.lineId);
    }
    const current = watched;
    if (current === null) return;
    const line = lineIn(view, current.lineId);
    if (line === undefined) {
      // Another basket: the watch ends with the one it was in, without a word.
      watched = null;
      return;
    }
    // A change of the watched line missed while the view could not hear its events.
    const before = current.known;
    const watch = followWatch(line);
    if (watch.tells === null) return;
    const reasons: Reasons = {
      watch: watch.tells,
      repeat: false,
      discount: false,
      watchEnded: watch.ended,
    };
    tell(session, line, reasons, before);
  };

  const hear = (notice: BasketNotice): void => {
    const session = following?.session;
    if (session === undefined) return;
    try {
      if (notice.kind === 'availability') {
        availabilityChanged(notice.view, session);
        return;
      }
      const { event } = notice;
      if (event.kind !== 'lineChanged') return;
      if (!firstTime(event.eventId)) return;
      lineChanged(event, session);
    } catch {
      log({ event: 'alertNoticeFailed' }, 'a basket notice could not be handled for alerts');
    }
  };

  // What waits is told by the reading once that reads every change again.
  reading?.onLevel(() => {
    if (readAloud() && following !== null) dropWaiting(following.session);
  });

  const dialog: AlertsDialog & AlertsTold = {
    said(states: () => readonly Question[]): void {
      // One that has its words goes by what was known then, also when it is this very line.
      const open = [...waiting.values()].filter(({ course }) => !course.worded);
      if (open.length === 0) return;
      const stated = states();
      if (stated.length === 0) return;
      const view = facades.query.view();
      if (!view.available) return;
      const telling = tellingStated(view, stated, false);
      for (const { lineId, course } of open) {
        const line = lineIn(view, lineId);
        if (line !== undefined) course.known = learnt(line.item, course.known, telling);
      }
    },

    start(session: FlowSession): void {
      if (following !== null) {
        // One subscription per call, however often the call starts following.
        following.session = session;
        return;
      }
      following = { session, unsubscribe: facades.query.onNotice(hear) };
    },

    set(change, session: FlowSession): void {
      // Alerts are switched by speech only, so never while speech is paused.
      if (session.paused()) return;
      const wantRepeats = typeof change.repeats === 'boolean' ? change.repeats : undefined;
      const wantDiscounts = typeof change.discounts === 'boolean' ? change.discounts : undefined;
      if (wantRepeats === undefined && wantDiscounts === undefined) {
        const now = { repeats, discounts };
        answer(session, () => withReading(alertsStatus(now)));
        return;
      }
      const told: { repeats?: SettingChange; discounts?: SettingChange } = {};
      if (wantRepeats !== undefined) {
        told.repeats = { on: wantRepeats, changed: wantRepeats !== repeats };
      }
      if (wantDiscounts !== undefined) {
        told.discounts = { on: wantDiscounts, changed: wantDiscounts !== discounts };
      }
      const optedIn = told.repeats?.on === true && told.repeats.changed;
      repeats = wantRepeats ?? repeats;
      discounts = wantDiscounts ?? discounts;
      if (!repeats) revise(session, withoutRepeat);
      if (!discounts) revise(session, withoutDiscount);
      /** The mention of the quantities already present, as the line was last worded. */
      let present: string | null = null;
      answer(
        session,
        () => {
          present = optedIn ? repeatsPresent(facades.query.view()) : null;
          return withReading(alertsChanged(told, present));
        },
        () => (present === null ? [] : [REPEATS]),
      );
    },

    watch(lineId: LineId, session: FlowSession): void {
      // A watch is asked for by speech only, so never while speech is paused.
      if (session.paused()) return;
      const view = facades.query.view();
      const line = view.available
        ? view.lines.find((candidate) => candidate.lineId === lineId && candidate.quantity > 0)
        : undefined;
      if (line === undefined) {
        // Why it was refused is told from the bill as it was when asked, with two exceptions, both
        // judged each time the reply is said, also when it is said again. While the bill shows the
        // line as removed, it is told from the bill as it is then: the item may have been scanned
        // since. While the bill cannot be read, the reply says that and nothing of the item. A bill
        // that could not be read when asked keeps that reply, whatever a later bill shows.
        answer(session, () => {
          const now = view.available ? facades.query.view() : view;
          if (!now.available) return cannotWatch(now, lineId);
          const removedNow = lineIn(now, lineId)?.quantity === 0;
          return cannotWatch(removedNow ? now : view, lineId);
        });
        return;
      }
      const previous = watched;
      if (previous?.lineId === lineId) {
        answer(session, () => alreadyWatching(previous.item));
        return;
      }
      if (previous !== null) revise(session, withoutWatch);
      watched = { lineId, item: line.item, known: stateOf(line) };
      answer(session, () => watching(line.item, previous?.item ?? null));
    },

    stopWatch(session: FlowSession): void {
      if (session.paused()) return;
      const previous = watched;
      if (previous === null) {
        answer(session, notWatching);
        return;
      }
      watched = null;
      revise(session, withoutWatch);
      answer(session, () => stoppedWatching(previous.item));
    },

    settings(): AlertSettings {
      return Object.freeze({ repeats, discounts, watchedLineId: watched?.lineId ?? null });
    },

    stop(): void {
      const current = following;
      following = null;
      watched = null;
      if (current === null) {
        waiting.clear();
        return;
      }
      try {
        current.unsubscribe();
        dropWaiting(current.session);
      } catch {
        waiting.clear();
        log({ event: 'alertStopFailed' }, 'alerts could not stop following cleanly');
      }
    },
  };
  return Object.freeze(dialog);
};
