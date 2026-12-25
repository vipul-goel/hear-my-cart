import type { EventKind } from '@hear-my-cart/contracts';
import type { AnnouncementKind } from '@hear-my-cart/domain/effects';

import type { BasketNotice } from '../services/facade.js';
import type { CallMessage, LaneMessage } from '../services/ports.js';

/*
 * Which part of the app acts on which delivery of the bus (`EventBus` in services/ports.ts), and
 * what may say something on the call for it (docs/TRD.md, sections 6.4, 9.2 and 10).
 *
 * The bus has three kinds of subscriber: a lane's (`subscribeLane`: every message of one lane), a
 * basket generation's (`subscribeBasket`: every numbered event of one generation) and a call's
 * (`subscribeCall`: every message of one call). A call hears the events of its basket only through
 * its basket source (`CallBasketSource`), which its query and draft facades follow; the query
 * facade then tells the call's other parts what changed in the call's view (`BasketNotice`). A
 * lane's subscribers hear the events of the lane's baskets only: a solo basket has no lane.
 *
 * In an app with the register's services, each call is joined to the bus as it connects: the
 * composition root builds the call's facades (compose.ts, call.ts) before the voice plugin builds
 * the call flow, and until the call ends they hear its messages, and the events of the basket
 * generation its link names. With the voice flow `full` the conversation runs over them; the probe
 * flow uses none of them. A call typed at a terminal in development (dev/typed-call) is joined in
 * the same way, by a wiring that the same code builds. Not joined are a call of an app without
 * those services and a call whose facades could not be built. The rows about a call hold for a
 * joined call that runs the conversation. What a call in a solo demo hears comes from the register
 * of that demo, which has a bus of its own (solo/register.ts), not from this bus. A part below that
 * is not built says so.
 *
 * Rules the wiring keeps:
 * - Each announcement has exactly one module that gives its words (ANNOUNCEMENT_SPEAKER), and the
 *   conversation routes it there and nowhere else: the two about pairing to the pairing dialog,
 *   and every other one to the outcomes dialog, whose contract names exactly those
 *   (`OutcomeAnnouncement`), so that an announcement neither dialog takes does not compile there.
 * - A basket event is said on the call only by the speakers BASKET_EVENT_ROUTES gives it. An alert
 *   about a change to a line and the outcome of a request about it are queued under that write's
 *   coalescing key, `lineChangeKey(lineId, version)`, so the call says that change once, at the
 *   higher priority of the two (docs/TRD.md, section 9.2). The correction of a value that the
 *   change made stale while the value was being said is a line of its own, with no such key: it is
 *   said after the line about the change, and leaves out what that line told
 *   (voice/session/facts/record.ts).
 * - Every other listener says nothing for a delivery, or says only that something the call was
 *   doing has ended because of it: the draft dialog ends a confirmation that a delivery overtakes,
 *   with its own words about that confirmation, and says nothing when the lane or the link ends.
 * - A call's basket source subscribes to the call's messages as the call's facades are built,
 *   before any dialog of the call does (CALL_MESSAGE_LISTENERS), so that the call's view follows a
 *   new link before any dialog hears of it.
 * - The feed-loss notice of the call session (`SessionPrompts.feedLoss`) is said when the
 *   register's source turns stale (EC-FRESH-01 in docs/EDGE_CASES.md; docs/FEATURES.md, F08), as
 *   well as after platform errors in a row. The session gives it for the errors, and the record of
 *   facts already said for the stale source, once each time it turns stale. A later notice takes
 *   the place of one still waiting to be said.
 */

/** A part of the app that acts on a delivery of the bus, directly or through a call's facades. */
export type Listener =
  /**
   * The register socket of a lane (register/ws): sends the lane's basket changes, changes of the
   * health of their source, request cards, pairing screens and session warnings on to the register,
   * and when the lane closes, tells the register its session ended and closes. It drops the lane's
   * other events, which reach the register in other ways.
   */
  | 'registerSocket'
  /**
   * The cashier session store (http/session): a closed lane ends its session, and the lane's
   * `pairingChanged` events start and stop the session's idle timer. It does nothing with the rest.
   */
  | 'sessionStore'
  /** The fault switch's watch (dev/inject), outside production: a closed lane clears its faults. */
  | 'faultWatch'
  /** The basket store (services/store): the last event delivered of each generation it holds. */
  | 'basketStore'
  /**
   * A call's basket source (`CallBasketSource`): gives the call's scope, the basket generation it
   * is linked to or its solo basket, changes it as a link goes live or ends, and passes on the
   * events of that generation to the call's facades. Each joined call has one, over its link as
   * pairing records it (call.ts).
   */
  | 'callSource'
  /**
   * The query facade of a call (services/query): applies every event of the call's basket to the
   * call's view, in sequence, and tells the call's other parts what changed (`BasketNotice`).
   */
  | 'queryFacade'
  /**
   * The draft facade of a call (services/draft): forgets the draft it holds when the call's scope
   * changes, or when a request is created in the draft's generation.
   */
  | 'draftFacade'
  /**
   * The conversation (voice/dialog/controller): routes each announcement to the module that gives
   * its words; the end of the link or of the lane stops alerts and resets the resolver.
   */
  | 'conversation'
  /** The draft dialog (voice/dialog/draft): ends a confirmation that a delivery overtakes. */
  | 'draftDialog'
  /**
   * The resolver (voice/dialog/resolve): forgets what it remembered of the basket when what the
   * call's view can give changes.
   */
  | 'resolver'
  /** Alerts (voice/dialog/alerts): repeat, discount and watch announcements about a line. */
  | 'alertsDialog'
  /**
   * The record of facts already said (voice/session/facts): hears every notice of the call's query
   * facade through the conversation (voice/dialog/controller/notice-listeners.ts), which also tells
   * it of each line as it is said. It corrects a value that was stale when it was said, and says
   * that the register's source turned stale.
   */
  | 'spokenFacts';

/**
 * A module that gives the words of an announcement: the pairing dialog (voice/dialog/pairing) or
 * the outcomes dialog (voice/dialog/outcomes).
 */
export type AnnouncementSpeaker = 'pairingDialog' | 'outcomesDialog';

/** What may say something on the call for a basket event. */
export type EventSpeaker =
  /** Alerts: a repeat, a discount or a watch announcement about the line. */
  | 'alertsDialog'
  /**
   * The announcement the domain queues for the call with the same change, said by its one speaker
   * (ANNOUNCEMENT_SPEAKER). For a change to a line: the outcome of a request about that write.
   */
  | 'announcement'
  /**
   * The record of facts already said: one correction of a value that was stale when it was said,
   * because the change came while it was being said (docs/TRD.md, section 10; EC-FRESH-07 in
   * docs/EDGE_CASES.md). It waits for the caller to be quiet, as an alert does, but no alert setting
   * turns it off and speech being paused does not hold it. It gives nothing that an alert or an
   * announcement about the same change has told.
   */
  | 'spokenFacts'
  /**
   * The feed-loss notice, in the words of the call session's own, when the register's source turns
   * stale (EC-FRESH-01): the record of facts already said queues it, in the place of any still
   * waiting (`FlowSayOptions.replaces`). Platform errors in a row give the same notice, from the
   * session itself.
   */
  | 'feedLoss';

export interface BasketEventRoute {
  /**
   * Who acts on the event: as a message of its lane, as an event of its generation, or through the
   * basket source of the call linked to it (or whose solo basket it is). The register socket, the
   * session store and the draft facade hear more events than they act on.
   */
  readonly listeners: readonly Listener[];
  /** Who acts on the query facade's notice that the event was applied to the call's view. */
  readonly noticed: readonly Listener[];
  /** What may say something on the call for it; none when nothing on the call says it. */
  readonly speakers: readonly EventSpeaker[];
}

const list = (...listeners: Listener[]): readonly Listener[] => Object.freeze(listeners);

const speakers = (...said: EventSpeaker[]): readonly EventSpeaker[] => Object.freeze(said);

const route = (
  listeners: readonly Listener[],
  noticed: readonly Listener[],
  said: readonly EventSpeaker[],
): BasketEventRoute => Object.freeze({ listeners, noticed, speakers: said });

/**
 * Who acts on every event: the basket store, and the basket source and query facade of the call
 * that follows the basket, when one does.
 */
const EVERY_EVENT = list('basketStore', 'callSource', 'queryFacade');

/**
 * Who acts on a change of the basket itself, or of the health of its source: those above, and the
 * register socket of its lane.
 */
const BASKET_CHANGE = list('registerSocket', ...EVERY_EVENT);

const NOBODY = list();

const SILENT = speakers();

const ANNOUNCED = speakers('announcement');

/**
 * Every message a lane's subscribers hear, and who acts on it. The register socket acts on each
 * kind, but on an event only when it is a change of the basket itself, or of the health of its
 * source; the session store acts on a closed lane and on the lane's `pairingChanged` events.
 */
export const LANE_MESSAGE_LISTENERS: Readonly<Record<LaneMessage['kind'], readonly Listener[]>> =
  Object.freeze({
    event: list('registerSocket', 'sessionStore'),
    card: list('registerSocket'),
    pairing: list('registerSocket'),
    sessionWarning: list('registerSocket'),
    laneClosed: list('registerSocket', 'sessionStore', 'faultWatch'),
  });

/** Every numbered basket event: who acts on it, who acts on its notice, and what may say it. */
export const BASKET_EVENT_ROUTES: Readonly<Record<EventKind, BasketEventRoute>> = Object.freeze({
  basketStarted: route(BASKET_CHANGE, NOBODY, SILENT),
  sampleLoaded: route(BASKET_CHANGE, list('spokenFacts'), speakers('spokenFacts')),
  lineChanged: route(
    BASKET_CHANGE,
    list('draftDialog', 'alertsDialog', 'spokenFacts'),
    speakers('alertsDialog', 'announcement', 'spokenFacts'),
  ),
  basketStateChanged: route(BASKET_CHANGE, NOBODY, ANNOUNCED),
  sourceHealthChanged: route(BASKET_CHANGE, NOBODY, speakers('feedLoss')),
  requestChanged: route(list(...EVERY_EVENT, 'draftFacade'), NOBODY, ANNOUNCED),
  pairingChanged: route(list(...EVERY_EVENT, 'sessionStore'), NOBODY, ANNOUNCED),
  closeBlocked: route(EVERY_EVENT, NOBODY, ANNOUNCED),
});

/**
 * Every message a joined call hears, and the parts that act on it, in the order it reaches them.
 * The call's one subscription hands a change of link first to the call's basket source, and through
 * it to the query and draft facades, which are built with it as the call connects. Then it hands
 * every message to the listeners of the call's session facade, in the order they subscribed: the
 * draft dialog, as the conversation's parts are built, and the conversation, as the call starts.
 */
export const CALL_MESSAGE_LISTENERS: Readonly<Record<CallMessage['kind'], readonly Listener[]>> =
  Object.freeze({
    link: list('callSource', 'draftDialog', 'conversation'),
    announcement: list('draftDialog', 'conversation'),
  });

/**
 * Every notice of a call's query facade, and the parts that act on it. A change of what the view
 * can give (a link that goes live or ends, a gap, a resync, a stale source) is told as
 * `availability`, whichever event caused it.
 */
export const NOTICE_LISTENERS: Readonly<Record<BasketNotice['kind'], readonly Listener[]>> =
  Object.freeze({
    applied: list('draftDialog', 'alertsDialog', 'spokenFacts'),
    availability: list('resolver', 'draftDialog', 'alertsDialog', 'spokenFacts'),
  });

/**
 * Every announcement, and the one module that gives its words: the pairing dialog for the two about
 * pairing, the outcomes dialog for the rest.
 */
export const ANNOUNCEMENT_SPEAKER: Readonly<Record<AnnouncementKind, AnnouncementSpeaker>> =
  Object.freeze({
    requestStatus: 'outcomesDialog',
    receiptOutstanding: 'outcomesDialog',
    approvedWaiting: 'outcomesDialog',
    closeBlocked: 'outcomesDialog',
    basketReady: 'outcomesDialog',
    reviewWithdrawn: 'outcomesDialog',
    checkoutCompleted: 'outcomesDialog',
    laneEnded: 'outcomesDialog',
    pairingLinked: 'pairingDialog',
    pairingNotCompleted: 'pairingDialog',
  });
