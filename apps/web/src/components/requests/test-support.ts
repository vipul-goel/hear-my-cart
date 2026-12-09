import {
  RequestCardSchema,
  type CardAction,
  type ExpiredReason,
  type FailedReason,
  type RequestCard,
  type RequestKind,
  type RequestStatus,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';

import { GENERATION } from '../basket/test-support.js';
import type { ChimePlayer } from './chime.js';
import type { FrameScheduler } from './receipts.js';

/*
 * Request cards for the register's tests, one kind per item of the demo catalog: instant coffee
 * from two to one, bread removed, a tea price review and a rice discount review with the catalog's
 * offer. Every card is parsed with the protocol's own schema, so it is one the server could send.
 */

/** Statuses in which the cashier can still act on a card. */
const ACTIONABLE: ReadonlySet<RequestStatus> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);

/** The controls each kind offers while it is actionable. */
export const ACTIONS_BY_KIND: Readonly<Record<RequestKind, readonly CardAction[]>> = {
  setQuantity: ['ApplyRequest', 'Discuss', 'Decline'],
  remove: ['ApplyRequest', 'Discuss', 'Decline'],
  priceReview: ['CloseReview', 'Discuss', 'Decline'],
  discountReview: ['ApplyRequest', 'CloseReview', 'Discuss', 'Decline'],
};

interface KindDefaults {
  readonly itemName: string;
  readonly size: string;
  readonly unitPricePaise: number;
  readonly existingQuantity: number;
  readonly requestedQuantity: number | null;
  readonly offerDiscountPaise: number | null;
  readonly lineId: string;
  readonly expectedLineVersion: number;
}

const KIND_DEFAULTS: Readonly<Record<RequestKind, KindDefaults>> = {
  setQuantity: {
    itemName: 'Instant coffee',
    size: '200 g',
    unitPricePaise: 24000,
    existingQuantity: 2,
    requestedQuantity: 1,
    offerDiscountPaise: null,
    lineId: 'line-coffee',
    expectedLineVersion: 5,
  },
  remove: {
    itemName: 'Bread',
    size: '400 g',
    unitPricePaise: 10000,
    existingQuantity: 1,
    requestedQuantity: 0,
    offerDiscountPaise: null,
    lineId: 'line-bread',
    expectedLineVersion: 1,
  },
  priceReview: {
    itemName: 'Tea',
    size: '250 g',
    unitPricePaise: 16000,
    existingQuantity: 1,
    requestedQuantity: null,
    offerDiscountPaise: null,
    lineId: 'line-tea',
    expectedLineVersion: 3,
  },
  discountReview: {
    itemName: 'Rice',
    size: '5 kg',
    unitPricePaise: 40000,
    existingQuantity: 1,
    requestedQuantity: null,
    offerDiscountPaise: 4000,
    lineId: 'line-rice',
    expectedLineVersion: 2,
  },
};

export interface CardFields {
  readonly requestId?: string;
  readonly kind?: RequestKind;
  readonly status?: RequestStatus;
  readonly generation?: number;
  readonly requestVersion?: number;
  readonly itemName?: string;
  readonly size?: string;
  readonly existingQuantity?: number;
  readonly requestedQuantity?: number | null;
  readonly offerDiscountPaise?: number | null;
  readonly origin?: VerifiedOrigin;
  readonly expiredReason?: ExpiredReason;
  readonly failedReason?: FailedReason;
  /** The controls on; by default every control of the kind while actionable, none otherwise. */
  readonly actions?: readonly CardAction[];
}

/**
 * A card of this kind and status, QUEUED instant coffee from two to one by default, on the
 * generation of the panels' test basket. A VERIFIED card is verified by command, an EXPIRED one
 * timed out and a FAILED one was rejected by the register, unless the fields say otherwise.
 */
export function requestCardOf(fields: CardFields = {}): RequestCard {
  const kind = fields.kind ?? 'setQuantity';
  const status = fields.status ?? 'QUEUED';
  const defaults = KIND_DEFAULTS[kind];
  const offerDiscountPaise =
    fields.offerDiscountPaise === undefined
      ? defaults.offerDiscountPaise
      : fields.offerDiscountPaise;
  const available = ACTIONABLE.has(status)
    ? ACTIONS_BY_KIND[kind].filter(
        (action) =>
          action !== 'ApplyRequest' || kind !== 'discountReview' || offerDiscountPaise !== null,
      )
    : [];
  return RequestCardSchema.parse({
    requestId: fields.requestId ?? `request-${kind}`,
    generation: fields.generation ?? GENERATION,
    requestVersion: fields.requestVersion ?? 1,
    kind,
    itemName: fields.itemName ?? defaults.itemName,
    size: fields.size ?? defaults.size,
    unitPricePaise: defaults.unitPricePaise,
    existingQuantity: fields.existingQuantity ?? defaults.existingQuantity,
    requestedQuantity:
      fields.requestedQuantity === undefined
        ? defaults.requestedQuantity
        : fields.requestedQuantity,
    offerDiscountPaise,
    lineId: defaults.lineId,
    expectedLineVersion: defaults.expectedLineVersion,
    status,
    origin: status === 'VERIFIED' ? (fields.origin ?? 'COMMAND') : null,
    expiredReason: status === 'EXPIRED' ? (fields.expiredReason ?? 'timeout') : null,
    failedReason: status === 'FAILED' ? (fields.failedReason ?? 'registerRejected') : null,
    actions: fields.actions ?? available,
  });
}

/** The same card as a new object, as the reducer holds a card that arrived again. */
export function sameCardAgain(card: RequestCard): RequestCard {
  return RequestCardSchema.parse({ ...card });
}

/** Animation frames that pass only when the test says so. */
export interface FakeFrames extends FrameScheduler {
  /** Runs the callbacks requested before this call, as one animation frame does. */
  frame(): void;
  /** How many callbacks wait for a frame. */
  waiting(): number;
}

export function fakeFrames(): FakeFrames {
  let nextHandle = 1;
  const callbacks = new Map<number, () => void>();
  return {
    request(callback) {
      const handle = nextHandle;
      nextHandle += 1;
      callbacks.set(handle, callback);
      return handle;
    },
    cancel(handle) {
      callbacks.delete(handle);
    },
    frame() {
      // A callback requested while the frame runs waits for the next one, as in a browser.
      for (const handle of [...callbacks.keys()]) {
        const callback = callbacks.get(handle);
        if (callback === undefined) continue;
        callbacks.delete(handle);
        callback();
      }
    },
    waiting: () => callbacks.size,
  };
}

/** A chime that counts its plays, and throws on each one when it is set to fail. */
export interface ChimeRecorder {
  readonly player: ChimePlayer;
  readonly plays: () => number;
}

export function chimeRecorder(fails = false): ChimeRecorder {
  let plays = 0;
  return {
    player: {
      play() {
        plays += 1;
        if (fails) throw new Error('The browser refused to start the sound.');
      },
    },
    plays: () => plays,
  };
}
