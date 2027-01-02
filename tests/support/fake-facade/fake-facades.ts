import {
  AddQuantitySchema,
  BasketIdSchema,
  CallHandleSchema,
  CommandIdSchema,
  DraftIdSchema,
  EventIdSchema,
  LaneLabelSchema,
  LineIdSchema,
  QuantitySchema,
  RequestIdSchema,
  VersionSchema,
  isAddition,
  isLineBound,
  isLineChange,
  isLineTopic,
  isOpenRequestStatus,
  isPlainTopic,
  isTerminalRequestStatus,
  type BasketMode,
  type BasketState,
  type CallHandle,
  type DraftId,
  type Event,
  type LaneLabel,
  type Line,
  type LineChangeCause,
  type LineId,
  type LineRequestKind,
  type Paise,
  type Quantity,
  type Request,
  type RequestStatus,
  type Sku,
  type Version,
} from '@hear-my-cart/contracts';
import { STANDARD_VARIANT, type Catalog, type CatalogItem } from '@hear-my-cart/domain/catalog';
import type { Announcement } from '@hear-my-cart/domain/effects';
import { err, ok, type Clock, type Result } from '@hear-my-cart/domain/kernel';
import { MAX_PAIRING_ATTEMPTS } from '@hear-my-cart/domain/pairing';
import {
  DRAFT_EXPIRY_MS,
  type DraftDiscardReason,
  type Proposal,
} from '@hear-my-cart/domain/requests';
import { loadCatalog } from '@hear-my-cart/server/services';
import {
  MAX_LATEST_CHANGES,
  NO_LINE_TARGET_VERSION,
  type AddItemDraftFacts,
  type BasketNotice,
  type BasketView,
  type CallMessage,
  type CallStanding,
  type Consent,
  type DraftFacts,
  type DraftRefusal,
  type FactsUnavailableReason,
  type ItemKey,
  type LaneReadback,
  type LineChangeFacts,
  type LineDraftFacts,
  type LineFacts,
  type LineTopicDraftFacts,
  type PairingStepRefusal,
  type PlainTopicDraftFacts,
  type SoloSignal,
  type SoloSignalRefusal,
  type SoloStartRefusal,
  type SpokenItem,
  type StoreItemFacts,
  type SubmitRefusal,
  type TopicToRaise,
  type Unsubscribe,
  type VoiceFacades,
  type WithdrawRefusal,
} from '@hear-my-cart/server/voice/dialog';

/*
 * Fake facades for dialog tests: the four facades of one call over an in-memory basket that the
 * test changes as the register would. They need no app, no register and no bus.
 *
 * They keep the parts of the facade contracts that a dialog can observe:
 * - a draft is refused in the order the request book refuses it, after the call's own checks
 *   (`notLinked`, `unavailable`, `requestOpen`, `basketClosed`, `notOnBill`,
 *   `quantityOutOfRange`, `noChange`; for an addition `unknownItem`, `itemOnBill` and
 *   `quantityOutOfRange` after the basket); a quantity of zero is a removal; a new draft replaces the
 *   old one; a draft expires `DRAFT_EXPIRY_MS` after it was made, by the given clock;
 * - a submit or a withdrawal needs a consumed consent of this call for that subject, and a consent
 *   is used once whatever the outcome; a submit is refused when the draft expired, its target line
 *   changed, or the item of an addition came on the bill;
 * - listeners run synchronously, before the method that caused the message returns, as the bus
 *   delivers them; a submit announces the new request, a status change announces the request;
 * - nothing about a basket is available before the call is linked or its solo demo starts;
 * - a solo demo has the lines a test gives it from the start, and its simulated cashier then has
 *   nothing left to scan (`allScanned`), unless the test gives it items to scan (`toScan`). A scan
 *   is on the bill before the signal returns;
 * - pairing steps change the call as the pairing rules do: only a refused code uses an attempt, and
 *   the attempts used are kept through a reservation, a confirmation and a link; a code that was
 *   accepted once is spent; `pairingNotCompleted` is announced only to a call that had confirmed.
 *   No pairing time limit runs by itself and no rate limit applies: the test ends a pairing.
 *
 * Every call that changes something is recorded in `calls`, in order, and so is each that was
 * refused, but for a `scanNext` with nothing left to scan, which the solo dialog asks for by itself.
 * The test's controls (`register`, `requests`, `pairing`) stand in for the cashier, the register and
 * the bus.
 */

/** One line of the starting basket, by catalog SKU, in register order. */
export interface FakeLineSeed {
  readonly sku: Sku;
  readonly quantity: Quantity;
  readonly discountPaise?: Paise;
}

/** The sample basket: instant coffee 2, rice 1, bread 1, tea 1. */
export const SAMPLE_LINES: readonly FakeLineSeed[] = Object.freeze([
  { sku: 'COF-I', quantity: 2 },
  { sku: 'RIC', quantity: 1 },
  { sku: 'BRD', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
]);

export interface FakeFacadeOptions {
  /** The clock drafts expire by and records are stamped with. */
  readonly clock: Clock;
  /** Default: the handle `fake-call`. */
  readonly call?: CallHandle;
  /** Default: the bundled demo catalog. */
  readonly catalog?: Catalog;
  /**
   * How the call starts: `linked` to a staffed lane's basket (the default), in a `solo` demo, or
   * `unpaired` with no basket.
   */
  readonly start?: 'linked' | 'solo' | 'unpaired';
  /** The basket's lines once the call has one. Default: the sample basket. */
  readonly lines?: readonly FakeLineSeed[];
  /**
   * What the simulated cashier of a solo demo still scans onto those lines, one item for each
   * `scanNext`. Default: nothing, so that the demo has its whole bill from the start.
   */
  readonly toScan?: readonly Sku[];
  /** The code `enterCode` accepts, once, and the lane it reserves. Default: no code matches. */
  readonly pairing?: { readonly code: string; readonly lane: string };
}

/** A call the dialog made through the fakes, with its outcome. */
export type FakeFacadeCall =
  | {
      readonly method: 'draft.create';
      readonly lineId: LineId;
      readonly proposal: Proposal;
      readonly result: Result<LineDraftFacts, DraftRefusal>;
    }
  | {
      readonly method: 'draft.createAddition';
      readonly item: ItemKey;
      readonly quantity: Quantity;
      readonly result: Result<AddItemDraftFacts, DraftRefusal>;
    }
  | {
      readonly method: 'draft.createTopic';
      readonly topic: TopicToRaise;
      readonly result: Result<LineTopicDraftFacts | PlainTopicDraftFacts, DraftRefusal>;
    }
  | {
      readonly method: 'draft.discard';
      readonly draftId: DraftId;
      readonly reason: DraftDiscardReason;
      /** False when the draft was not the call's current one, so nothing changed. */
      readonly discarded: boolean;
    }
  | {
      readonly method: 'request.submit';
      readonly consent: Consent;
      readonly result: Result<Request, SubmitRefusal>;
    }
  | {
      readonly method: 'request.withdraw';
      readonly consent: Consent;
      readonly result: Result<Request, WithdrawRefusal>;
    }
  | {
      readonly method: 'session.enterCode';
      readonly code: string;
      readonly result: Result<LaneReadback, PairingStepRefusal>;
    }
  | {
      readonly method: 'session.confirmLane' | 'session.rejectLane';
      readonly result: Result<null, PairingStepRefusal>;
    }
  | { readonly method: 'session.startSolo'; readonly result: Result<null, SoloStartRefusal> }
  | {
      readonly method: 'session.soloSignal';
      readonly signal: SoloSignal;
      readonly result: Result<null, SoloSignalRefusal>;
    }
  | { readonly method: 'query.close' };

/** What the test does as the register and its cashier. Each change is delivered at once. */
export interface FakeRegister {
  /** The line on the bill for a SKU (quantity above zero), or null. */
  line(sku: Sku): LineFacts | null;
  /** Scans one unit: a new line, or one more on the active line of that SKU. */
  scan(sku: Sku): LineFacts;
  /** Sets the active line of a SKU to a quantity; zero removes it and keeps it as removed. */
  setQuantity(sku: Sku, quantity: Quantity): LineFacts;
  /** Sets the discount of the active line of a SKU. */
  setDiscount(sku: Sku, discountPaise: Paise): LineFacts;
  /** Ready, an edit of a ready basket, End, or a cancellation. */
  setState(state: BasketState): void;
  /** Makes the call's view unavailable for a reason, or available again (null). */
  setAvailability(reason: Exclude<FactsUnavailableReason, 'notLinked'> | null): void;
  /** What the store declares complete. */
  setCompleteness(completeness: { readonly prices: boolean; readonly discounts: boolean }): void;
}

/** What the test does as the cashier deciding requests, and as the request book's deadlines. */
export interface FakeRequests {
  /**
   * Changes a request and announces it to the call when its status changed. The version rises by
   * one and the timestamps follow when the status changes. The changes must give a valid request.
   */
  update(requestId: Request['requestId'], changes: Partial<Request>): Request;
  /** Every request the call sent, oldest first, as it stands now. */
  sent(): readonly Request[];
}

/** What the test does as the pairing service, the lane and the bus. */
export interface FakePairing {
  /** The cashier accepts the confirmed caller: the link goes live and the call is told. */
  accept(): void;
  /**
   * The pairing ended without a link: the cashier rejected it, or a time limit passed. The call is
   * unpaired again. It is told only if the shopper had confirmed; a call that had only reserved
   * hears nothing.
   */
  notCompleted(): void;
  /**
   * The lane ended the call's link. At a cancellation or a reset the call is told why, then the
   * link ends; at the end of the lane's session the link ends, then the call is told.
   */
  endLink(reason: Extract<Announcement, { readonly kind: 'laneEnded' }>['reason']): void;
  /** Delivers any message to the call, as the bus would. */
  deliver(message: CallMessage): void;
}

export interface FakeFacades extends VoiceFacades {
  readonly callHandle: CallHandle;
  readonly catalog: Catalog;
  readonly register: FakeRegister;
  readonly requests: FakeRequests;
  readonly pairing: FakePairing;
  /** Every recorded call, oldest first. */
  readonly calls: readonly FakeFacadeCall[];
  /** True once the query facade was closed. */
  readonly closed: boolean;
}

const FAKE_LANE = 'Lane A';
const FAKE_GENERATION = 1;

/** Builds the fake facades of one call. */
export function createFakeFacades(options: FakeFacadeOptions): FakeFacades {
  const { clock } = options;
  const callHandle = options.call ?? CallHandleSchema.parse('fake-call');
  const catalog = options.catalog ?? loadCatalog();
  const seeds = options.lines ?? SAMPLE_LINES;
  const start = options.start ?? 'linked';

  const calls: FakeFacadeCall[] = [];
  const noticeListeners = new Set<(notice: BasketNotice) => void>();
  const messageListeners = new Set<(message: CallMessage) => void>();

  let counter = 0;
  const nextId = (prefix: string): string => {
    counter += 1;
    return `${prefix}-${String(counter)}`;
  };

  // The basket.
  const basketId = BasketIdSchema.parse('fake-basket');
  let mode: BasketMode = start === 'solo' ? 'solo' : 'staffed';
  let hasBasket = false;
  let lines: Line[] = [];
  let state: BasketState = 'SCANNING';
  let revision = 0;
  let sequence = 0;
  let availability: Exclude<FactsUnavailableReason, 'notLinked'> | null = null;
  let completeness = {
    prices: catalog.completeness.prices,
    discounts: catalog.completeness.discounts,
  };
  let changes: LineChangeFacts[] = [];
  /** What the simulated cashier has not scanned yet, the next item first. */
  const toScan = [...(options.toScan ?? [])];

  // Drafts and requests.
  let draft: DraftFacts | null = null;
  const requests: Request[] = [];
  const usedConsents = new Set<string>();

  // Pairing.
  let lane: LaneLabel = LaneLabelSchema.parse(options.pairing?.lane ?? FAKE_LANE);
  let standing: CallStanding = { state: 'unpaired', failedAttempts: 0 };
  /** The refused codes of this call, kept whatever its standing. */
  let failedAttempts = 0;
  /** The code that can still be entered; null once it reserved the lane. */
  let openCode: string | null = options.pairing?.code ?? null;
  let closed = false;

  const itemOf = (sku: Sku): CatalogItem => {
    const item = catalog.item(sku, STANDARD_VARIANT);
    if (item === null) throw new Error(`The fake catalog has no item ${sku}.`);
    return item;
  };

  const spoken = (item: CatalogItem): SpokenItem =>
    Object.freeze({
      sku: item.sku,
      variant: item.variant,
      name: item.name,
      spokenName: item.spokenName,
      size: item.size,
      unit: item.unit,
      unitPlural: item.unitPlural,
    });

  /** True when the catalog has an offer for the line's item; false when it cannot be read. */
  const hasOffer = (line: Line): boolean => {
    try {
      return catalog.offerFor(line.sku, line.variant) !== null;
    } catch {
      return false;
    }
  };

  /** What the store has of one item: its price and its offer. */
  const storeItemOf = (item: CatalogItem): StoreItemFacts =>
    Object.freeze({
      item: spoken(item),
      unitPricePaise: item.unitPricePaise,
      offerPaise: catalog.offerFor(item.sku, item.variant)?.discountPaise ?? null,
    });

  /** The price and the offer of every item of the catalog; null when it cannot be read whole. */
  const storeFacts = (): readonly StoreItemFacts[] | null => {
    try {
      return Object.freeze(catalog.items.map(storeItemOf));
    } catch {
      return null;
    }
  };

  const factsOf = (line: Line): LineFacts =>
    Object.freeze({
      lineId: line.lineId,
      version: line.version,
      item: spoken(itemOf(line.sku)),
      quantity: line.quantity,
      unitPricePaise: line.unitPricePaise,
      discountPaise: line.discountPaise,
      linePricePaise: line.extendedNetPaise,
      hasOffer: hasOffer(line),
    });

  const makeLine = (sku: Sku, quantity: Quantity, discountPaise: Paise): Line => {
    const item = itemOf(sku);
    return Object.freeze({
      lineId: LineIdSchema.parse(nextId('fake-line')),
      sku: item.sku,
      variant: item.variant,
      version: 1,
      size: item.size,
      quantity,
      unitPricePaise: item.unitPricePaise,
      discountPaise,
      extendedNetPaise: quantity * item.unitPricePaise - discountPaise,
    });
  };

  const totalPaise = (): Paise => lines.reduce((sum, line) => sum + line.extendedNetPaise, 0);

  const view = (): BasketView => {
    if (!hasBasket) return Object.freeze({ available: false, reason: 'notLinked' });
    if (availability !== null) return Object.freeze({ available: false, reason: availability });
    return Object.freeze({
      available: true,
      mode,
      state,
      revision,
      lines: Object.freeze(lines.filter((line) => line.quantity > 0).map(factsOf)),
      removed: Object.freeze(lines.filter((line) => line.quantity === 0).map(factsOf)),
      totalPaise: totalPaise(),
      pricesComplete: completeness.prices,
      discountsComplete: completeness.discounts,
      changes: Object.freeze([...changes]),
      catalog: Object.freeze(catalog.items.map(spoken)),
      store: storeFacts(),
    });
  };

  const notify = (notice: BasketNotice): void => {
    if (closed) return;
    for (const listener of [...noticeListeners]) listener(notice);
  };

  const deliver = (message: CallMessage): void => {
    for (const listener of [...messageListeners]) listener(message);
  };

  const announce = (announcement: Announcement): void => {
    deliver({ kind: 'announcement', announcement });
  };

  const envelope = () => {
    sequence += 1;
    return {
      eventId: EventIdSchema.parse(nextId('fake-event')),
      basketId,
      generation: FAKE_GENERATION,
      sequence,
      emittedAt: clock.now(),
    };
  };

  /** Gives the call a basket of the seed lines, as a link or a solo demo does. */
  const openBasket = (basketMode: BasketMode): void => {
    mode = basketMode;
    hasBasket = true;
    lines = seeds.map((seed) => makeLine(seed.sku, seed.quantity, seed.discountPaise ?? 0));
    state = 'SCANNING';
    revision = lines.length === 0 ? 0 : 1;
    changes = [];
    notify({ kind: 'availability', view: view() });
  };

  /** Returns the call to unpaired with its failed attempts kept. */
  const unpair = (): void => {
    standing = { state: 'unpaired', failedAttempts };
  };

  const closeBasket = (): void => {
    hasBasket = false;
    draft = null;
    notify({ kind: 'availability', view: view() });
  };

  const requireBasket = (): void => {
    if (!hasBasket) throw new Error('The call has no basket yet: link it or start its solo demo.');
  };

  /** Records one register write to a line and delivers it. */
  const writeLine = (before: Line | null, after: Line, cause: LineChangeCause): LineFacts => {
    requireBasket();
    if (state === 'CLOSED') throw new Error('The fake basket is closed.');
    const index = before === null ? -1 : lines.findIndex((line) => line.lineId === before.lineId);
    if (index === -1) lines = [...lines, after];
    else lines = lines.map((line, at) => (at === index ? after : line));
    revision += 1;
    changes = [
      ...changes,
      Object.freeze({
        revision,
        cause,
        before: before === null ? null : factsOf(before),
        after: factsOf(after),
      }),
    ].slice(-MAX_LATEST_CHANGES);
    const event: Event = {
      ...envelope(),
      revision,
      kind: 'lineChanged',
      payload: {
        commandId: CommandIdSchema.parse(nextId('fake-command')),
        cause,
        before,
        after,
        totalPaise: totalPaise(),
      },
    };
    if (availability === null) notify({ kind: 'applied', event });
    return factsOf(after);
  };

  const activeLine = (sku: Sku): Line | null =>
    lines.find((line) => line.sku === sku && line.quantity > 0) ?? null;

  const requireActive = (sku: Sku): Line => {
    const line = activeLine(sku);
    if (line === null) throw new Error(`The fake basket has no ${sku} on the bill.`);
    return line;
  };

  const changedLine = (line: Line, quantity: Quantity, discountPaise: Paise): Line =>
    Object.freeze({
      ...line,
      version: line.version + 1,
      quantity,
      discountPaise: quantity === 0 ? 0 : discountPaise,
      extendedNetPaise: quantity * line.unitPricePaise - (quantity === 0 ? 0 : discountPaise),
    });

  const openRequest = (): Request | null =>
    requests.find((request) => isOpenRequestStatus(request.status)) ?? null;

  const currentDraft = (): DraftFacts | null => {
    if (draft !== null && clock.now() >= draft.draft.expiresAt) draft = null;
    return draft;
  };

  /** Why the call can make no draft now, whatever it asks for; null when it can. */
  const noDraftNow = (): DraftRefusal | null => {
    if (!hasBasket) return 'notLinked';
    if (availability !== null) return 'unavailable';
    if (openRequest() !== null) return 'requestOpen';
    return state === 'CLOSED' ? 'basketClosed' : null;
  };

  /** The fields every new draft has. */
  const draftFields = () => ({
    draftId: DraftIdSchema.parse(nextId('fake-draft')),
    expiresAt: clock.now() + DRAFT_EXPIRY_MS,
    readback: 'reading' as const,
  });

  /** The line on the bill a draft can be about, or null. */
  const lineOnBill = (lineId: LineId): Line | null =>
    lines.find((line) => line.lineId === lineId && line.quantity > 0) ?? null;

  /** The number a consent for a draft must name now, or null when there is none. */
  const targetNow = ({ draft: of }: DraftFacts): Version | null => {
    if (isLineBound(of)) return lines.find((line) => line.lineId === of.lineId)?.version ?? null;
    if (isPlainTopic(of)) return NO_LINE_TARGET_VERSION;
    return additionTarget(of.sku);
  };

  /**
   * The number of an addition of this item now: one more than the number of lines the bill has ever
   * had of it, removed ones included, and null while the item is on the bill.
   */
  const additionTarget = (sku: Sku): Version | null => {
    if (activeLine(sku) !== null) return null;
    const ever = lines.filter((line) => line.sku === sku).length;
    return VersionSchema.parse(NO_LINE_TARGET_VERSION + ever);
  };

  /** The line a request is bound to, and what was expected of it. */
  const boundTo = ({ draft: of }: DraftFacts) => {
    const line = isLineBound(of) ? lineOnBill(of.lineId) : null;
    if (line === null) throw new Error('The fake draft is bound to no line on the bill.');
    const { lineId, version: lineVersion, quantity, unitPricePaise, discountPaise } = line;
    return { lineId, expected: { lineVersion, quantity, unitPricePaise, discountPaise } };
  };

  /** The request a sent draft becomes: QUEUED, and bound to what the draft is bound to. */
  const requestOf = (facts: DraftFacts): Request => {
    const { draft: of } = facts;
    const now = clock.now();
    const fields = {
      requestId: RequestIdSchema.parse(nextId('fake-request')),
      version: 1,
      basketId,
      generation: FAKE_GENERATION,
      status: 'QUEUED',
      decision: null,
      commandId: null,
      origin: null,
      expiredReason: null,
      failedReason: null,
      observed: null,
      timestamps: { queuedAt: now, approvedAt: null, closedAt: null, updatedAt: now },
    } as const;
    if (isLineChange(of)) {
      const { kind, proposedQuantity } = of;
      return Object.freeze({ ...fields, ...boundTo(facts), kind, proposedQuantity });
    }
    if (isAddition(of)) {
      const { kind, sku, variant, quantity } = of;
      return Object.freeze({ ...fields, kind, sku, variant, quantity, sentAtRevision: revision });
    }
    if (isLineTopic(of)) {
      return Object.freeze({ ...fields, ...boundTo(facts), kind: of.kind, topic: of.topic });
    }
    return Object.freeze({ ...fields, kind: of.kind, topic: of.topic });
  };

  /**
   * True when a consent is refused before anything else: not consumed, of another call, for
   * another kind of subject, or already used. A consent that passes is used up here.
   */
  const refusesConsent = (consent: Consent, subject: Consent['subject']['kind']): boolean => {
    if (consent.call !== callHandle || consent.state !== 'consumed') return true;
    if (consent.subject.kind !== subject) return true;
    if (usedConsents.has(consent.id)) return true;
    usedConsents.add(consent.id);
    return false;
  };

  const register: FakeRegister = {
    line(sku) {
      const line = activeLine(sku);
      return line === null ? null : factsOf(line);
    },
    scan(sku) {
      const line = activeLine(sku);
      if (line === null) return writeLine(null, makeLine(sku, 1, 0), 'scan');
      return writeLine(line, changedLine(line, line.quantity + 1, line.discountPaise), 'scan');
    },
    setQuantity(sku, quantity) {
      const line = requireActive(sku);
      const next = QuantitySchema.parse(quantity);
      return writeLine(line, changedLine(line, next, line.discountPaise), 'setQuantity');
    },
    setDiscount(sku, discountPaise) {
      const line = requireActive(sku);
      return writeLine(line, changedLine(line, line.quantity, discountPaise), 'riceOffer');
    },
    setState(next) {
      requireBasket();
      const reason =
        state === 'SCANNING' && next === 'READY'
          ? 'ready'
          : state === 'READY' && next === 'SCANNING'
            ? 'edited'
            : state === 'READY' && next === 'CLOSED'
              ? 'checkoutCompleted'
              : state === 'SCANNING' && next === 'CLOSED'
                ? 'laneCancelled'
                : null;
      if (reason === null) throw new Error(`The fake basket cannot go from ${state} to ${next}.`);
      const from = state;
      state = next;
      revision += 1;
      const event: Event = {
        ...envelope(),
        revision,
        kind: 'basketStateChanged',
        payload: { from, to: next, reason },
      };
      if (availability === null) notify({ kind: 'applied', event });
    },
    setAvailability(reason) {
      availability = reason;
      notify({ kind: 'availability', view: view() });
    },
    setCompleteness(next) {
      completeness = { prices: next.prices, discounts: next.discounts };
    },
  };

  const fakeRequests: FakeRequests = {
    update(requestId, change) {
      const index = requests.findIndex((request) => request.requestId === requestId);
      const current = requests[index];
      if (current === undefined) throw new Error('The fake has no such request.');
      const status: RequestStatus = change.status ?? current.status;
      const moved = status !== current.status;
      const now = clock.now();
      // The compiler has checked that the changes fit one kind of request. That it is the kind of
      // this request, and that the two together are a valid one, is the test's to see to.
      const next = Object.freeze({
        ...current,
        ...change,
        version: change.version ?? (moved ? current.version + 1 : current.version),
        timestamps: change.timestamps ?? {
          ...current.timestamps,
          updatedAt: moved ? now : current.timestamps.updatedAt,
          closedAt: moved && isTerminalRequestStatus(status) ? now : current.timestamps.closedAt,
        },
      }) as Request;
      requests[index] = next;
      if (moved) announce({ kind: 'requestStatus', request: next });
      return next;
    },
    sent() {
      return Object.freeze([...requests]);
    },
  };

  const pairing: FakePairing = {
    accept() {
      if (standing.state !== 'confirmed') throw new Error('No confirmed caller to accept.');
      lane = standing.readback.lane;
      standing = { state: 'linked', lane };
      openBasket('staffed');
      deliver({
        kind: 'link',
        link: { basketId, generation: FAKE_GENERATION, lane },
      });
      announce({ kind: 'pairingLinked' });
    },
    notCompleted() {
      if (standing.state !== 'confirmed' && standing.state !== 'reserved') {
        throw new Error('No pairing in progress.');
      }
      const told = standing.state === 'confirmed';
      unpair();
      if (told) announce({ kind: 'pairingNotCompleted' });
    },
    endLink(reason) {
      if (standing.state !== 'linked') throw new Error('The call is not linked.');
      // The lane's own step tells the call of a cancellation or a reset, while it is still linked.
      if (reason !== 'sessionEnded') announce({ kind: 'laneEnded', reason });
      unpair();
      closeBasket();
      deliver({ kind: 'link', link: null });
      if (reason === 'sessionEnded') announce({ kind: 'laneEnded', reason });
    },
    deliver,
  };

  const facades: FakeFacades = {
    callHandle,
    catalog,
    register,
    requests: fakeRequests,
    pairing,
    calls,
    get closed() {
      return closed;
    },

    query: {
      view,
      onNotice(listener): Unsubscribe {
        noticeListeners.add(listener);
        return () => {
          noticeListeners.delete(listener);
        };
      },
      close() {
        calls.push({ method: 'query.close' });
        closed = true;
        noticeListeners.clear();
      },
    },

    draft: {
      create(lineId, proposal) {
        const result = ((): Result<LineDraftFacts, DraftRefusal> => {
          const refusal = noDraftNow();
          if (refusal !== null) return err(refusal);
          const line = lineOnBill(lineId);
          if (line === null) return err('notOnBill');
          let kind: LineRequestKind;
          let proposedQuantity: Quantity | null;
          switch (proposal.kind) {
            case 'setQuantity':
              if (!QuantitySchema.safeParse(proposal.quantity).success) {
                return err('quantityOutOfRange');
              }
              if (proposal.quantity === line.quantity) return err('noChange');
              kind = proposal.quantity === 0 ? 'remove' : 'setQuantity';
              proposedQuantity = proposal.quantity;
              break;
            case 'remove':
              kind = 'remove';
              proposedQuantity = 0;
              break;
            case 'priceReview':
            case 'discountReview':
              kind = proposal.kind;
              proposedQuantity = null;
              break;
          }
          const made: LineDraftFacts = Object.freeze({
            draft: Object.freeze({
              ...draftFields(),
              lineId: line.lineId,
              lineVersion: line.version,
              kind,
              proposedQuantity,
            }),
            line: factsOf(line),
            targetVersion: line.version,
          });
          draft = made;
          return ok(made);
        })();
        calls.push({ method: 'draft.create', lineId, proposal, result });
        return result;
      },
      createAddition(item, quantity) {
        const result = ((): Result<AddItemDraftFacts, DraftRefusal> => {
          const refusal = noDraftNow();
          if (refusal !== null) return err(refusal);
          const { sku, variant } = item;
          const found = catalog.item(sku, variant);
          if (found === null) return err('unknownItem');
          if (activeLine(sku) !== null) return err('itemOnBill');
          if (!AddQuantitySchema.safeParse(quantity).success) return err('quantityOutOfRange');
          const made: AddItemDraftFacts = Object.freeze({
            draft: Object.freeze({ ...draftFields(), kind: 'addItem', sku, variant, quantity }),
            storeItem: storeItemOf(found),
            targetVersion: additionTarget(sku) ?? NO_LINE_TARGET_VERSION,
          });
          draft = made;
          return ok(made);
        })();
        calls.push({ method: 'draft.createAddition', item, quantity, result });
        return result;
      },
      createTopic(topic) {
        const result = ((): Result<LineTopicDraftFacts | PlainTopicDraftFacts, DraftRefusal> => {
          const refusal = noDraftNow();
          if (refusal !== null) return err(refusal);
          if (topic.lineId === null) {
            const made: PlainTopicDraftFacts = Object.freeze({
              draft: Object.freeze({ ...draftFields(), kind: 'topic', topic: topic.topic }),
              targetVersion: NO_LINE_TARGET_VERSION,
            });
            draft = made;
            return ok(made);
          }
          const line = lineOnBill(topic.lineId);
          if (line === null) return err('notOnBill');
          const { lineId, version: lineVersion } = line;
          const made: LineTopicDraftFacts = Object.freeze({
            draft: Object.freeze({
              ...draftFields(),
              lineId,
              lineVersion,
              kind: 'topic',
              topic: topic.topic,
            }),
            line: factsOf(line),
            targetVersion: lineVersion,
          });
          draft = made;
          return ok(made);
        })();
        calls.push({ method: 'draft.createTopic', topic, result });
        return result;
      },
      current: currentDraft,
      targetVersion(draftId): Version | null {
        const current = currentDraft();
        if (current === null || current.draft.draftId !== draftId) return null;
        return targetNow(current);
      },
      discard(draftId, reason) {
        const discarded = currentDraft()?.draft.draftId === draftId;
        if (discarded) draft = null;
        calls.push({ method: 'draft.discard', draftId, reason, discarded });
      },
    },

    request: {
      open: openRequest,
      latest() {
        return requests.at(-1) ?? null;
      },
      submit(consent) {
        const result = ((): Result<Request, SubmitRefusal> => {
          if (refusesConsent(consent, 'draft') || consent.subject.kind !== 'draft') {
            return err('notConsented');
          }
          if (!hasBasket) return err('notLinked');
          const pending = draft;
          if (pending === null || pending.draft.draftId !== consent.subject.draftId) {
            return err('draftNotFound');
          }
          if (clock.now() >= pending.draft.expiresAt) {
            draft = null;
            return err('draftExpired');
          }
          if (openRequest() !== null) return err('requestOpen');
          if (state === 'CLOSED') return err('basketClosed');
          if (
            targetNow(pending) !== pending.targetVersion ||
            consent.targetVersion !== pending.targetVersion
          ) {
            return err('targetChanged');
          }
          const request = requestOf(pending);
          draft = null;
          requests.push(request);
          return ok(request);
        })();
        calls.push({ method: 'request.submit', consent, result });
        if (result.ok) announce({ kind: 'requestStatus', request: result.value });
        return result;
      },
      withdraw(consent) {
        const result = ((): Result<Request, WithdrawRefusal> => {
          if (refusesConsent(consent, 'withdrawal') || consent.subject.kind !== 'withdrawal') {
            return err('notConsented');
          }
          if (!hasBasket) return err('notLinked');
          const { requestId } = consent.subject;
          const index = requests.findIndex((request) => request.requestId === requestId);
          const current = requests[index];
          if (current === undefined) return err('notFound');
          if (current.version !== consent.targetVersion) return err('staleVersion');
          if (
            current.status !== 'QUEUED' &&
            current.status !== 'DELIVERED' &&
            current.status !== 'DISCUSS'
          ) {
            return err('notAllowed');
          }
          const now = clock.now();
          const withdrawn: Request = Object.freeze({
            ...current,
            version: current.version + 1,
            status: 'WITHDRAWN',
            timestamps: { ...current.timestamps, closedAt: now, updatedAt: now },
          });
          requests[index] = withdrawn;
          return ok(withdrawn);
        })();
        calls.push({ method: 'request.withdraw', consent, result });
        if (result.ok) announce({ kind: 'requestStatus', request: result.value });
        return Promise.resolve(result);
      },
    },

    session: {
      standing() {
        return standing;
      },
      enterCode(code) {
        const result = ((): Result<LaneReadback, PairingStepRefusal> => {
          if (standing.state === 'solo') return err('solo');
          if (standing.state !== 'unpaired') return err('callBusy');
          if (failedAttempts >= MAX_PAIRING_ATTEMPTS) return err('attemptsExhausted');
          if (openCode === null || code !== openCode) {
            failedAttempts += 1;
            unpair();
            return err('codeNotAccepted');
          }
          openCode = null;
          const readback: LaneReadback = Object.freeze({ store: catalog.store.name, lane });
          standing = { state: 'reserved', readback };
          return ok(readback);
        })();
        calls.push({ method: 'session.enterCode', code, result });
        return result;
      },
      confirmLane() {
        const result = ((): Result<null, PairingStepRefusal> => {
          if (standing.state === 'solo') return err('solo');
          // A repeated confirmation is accepted and changes nothing.
          if (standing.state === 'confirmed') return ok(null);
          if (standing.state !== 'reserved') return err('notReserved');
          standing = { state: 'confirmed', readback: standing.readback };
          return ok(null);
        })();
        calls.push({ method: 'session.confirmLane', result });
        return result;
      },
      rejectLane() {
        const told = standing.state === 'confirmed';
        const result = ((): Result<null, PairingStepRefusal> => {
          if (standing.state === 'solo') return err('solo');
          if (standing.state !== 'reserved' && standing.state !== 'confirmed') {
            return err('notReserved');
          }
          unpair();
          return ok(null);
        })();
        calls.push({ method: 'session.rejectLane', result });
        if (told) announce({ kind: 'pairingNotCompleted' });
        return result;
      },
      startSolo() {
        const result = ((): Result<null, SoloStartRefusal> => {
          if (standing.state !== 'unpaired') return err('callBusy');
          standing = { state: 'solo' };
          openBasket('solo');
          return ok(null);
        })();
        calls.push({ method: 'session.startSolo', result });
        return result;
      },
      soloSignal(signal) {
        const result = ((): Result<null, SoloSignalRefusal> => {
          if (standing.state !== 'solo') return err('notSolo');
          if (state === 'CLOSED') return err('basketClosed');
          if (signal === 'advance')
            return openRequest() === null ? err('nothingWaiting') : ok(null);
          if (signal === 'scanNext' && (toScan.length === 0 || state === 'READY')) {
            return err('allScanned');
          }
          if (openRequest() !== null) return err('requestOpen');
          if (signal === 'scanNext') return ok(null);
          if (toScan.length > 0) return err('stillScanning');
          if (state === 'READY') return err('alreadyReady');
          return ok(null);
        })();
        const nothingLeft = !result.ok && result.error === 'allScanned';
        if (!nothingLeft) calls.push({ method: 'session.soloSignal', signal, result });
        const scanned = result.ok && signal === 'scanNext' ? toScan.shift() : undefined;
        if (scanned !== undefined) register.scan(scanned);
        if (result.ok && signal === 'reviewTotal' && state === 'SCANNING') {
          register.setState('READY');
          announce({ kind: 'basketReady' });
        }
        return result;
      },
      onMessage(listener): Unsubscribe {
        messageListeners.add(listener);
        return () => {
          messageListeners.delete(listener);
        };
      },
    },
  };

  if (start === 'linked') {
    standing = { state: 'linked', lane };
    openBasket('staffed');
  } else if (start === 'solo') {
    standing = { state: 'solo' };
    openBasket('solo');
  }

  return facades;
}
