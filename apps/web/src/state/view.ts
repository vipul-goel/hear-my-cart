import type {
  ActionId,
  Basket,
  CashierCommand,
  CommandResult,
  EpochMs,
  LaneLabel,
  RegisterCatalogItem,
  RequestCard,
  ServerErrorReason,
  ServerEvent,
} from '@hear-my-cart/contracts';
import type { ReactNode } from 'react';

/*
 * What the register screen shows and what its controls can do. The panels read only this view
 * and act only through these actions; the socket client and the event reducer produce them.
 */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A command as a control sends it. The client adds a fresh action ID to every send. */
export type CommandDraft = DistributiveOmit<CashierCommand, 'actionId'>;

/** Where the browser's lane session stands. */
export type SessionPhase =
  /** No lane: the browser offers to open one. */
  | 'noLane'
  /** A lane request is on its way. */
  | 'opening'
  /** The socket is connecting and no snapshot has arrived since. */
  | 'connecting'
  /** Connected, with a current snapshot. The only phase in which commands are sent. */
  | 'live'
  /** The connection was lost and the browser is reconnecting. What is shown may be out of date. */
  | 'reconnecting'
  /** The session ended: it expired or its lane closed. The browser offers a new lane. */
  | 'ended';

/** Why the last lane request failed. */
export type LaneError =
  /** Too many lanes from this browser's address; try again later. */
  | 'rateLimited'
  /** The server refused the request. */
  | 'refused'
  /** The server could not be reached or failed. */
  | 'unavailable';

/** How a new lane starts: with an empty basket, or with the sample lines loaded. */
export type LaneStart = 'empty' | 'sample';

/** The lane's pairing state, as the last `PairingState` of the basket's generation gave it. */
export type PairingView = Omit<Extract<ServerEvent, { type: 'PairingState' }>, 'type'>;

/** A pending caller the cashier can accept or reject, from the last `PairingOffer`. */
export type PairingOfferView = Omit<Extract<ServerEvent, { type: 'PairingOffer' }>, 'type'>;

/** A command this browser sent, and the server's answer once its `Ack` arrives. */
export interface SentCommand {
  readonly actionId: ActionId;
  readonly command: CommandDraft;
  /** Null until the `Ack` arrives. */
  readonly result: CommandResult | null;
}

/** The most commands `RegisterView.recent` holds; older ones drop off first. */
export const MAX_RECENT_COMMANDS = 20;

export interface RegisterView {
  readonly phase: SessionPhase;
  /** Why the last lane request failed; null once a lane opens or when none failed. */
  readonly laneError: LaneError | null;
  /** The lane this browser's session holds; null before one is open. */
  readonly lane: LaneLabel | null;
  /** The basket as the server last sent it; null before the first snapshot. */
  readonly basket: Basket | null;
  /** What the register sells, from the last snapshot. */
  readonly catalog: readonly RegisterCatalogItem[];
  /** The pairing state of the basket's generation; null until the server sent one. */
  readonly pairing: PairingView | null;
  /** The pending caller of the basket's generation while it stands; otherwise null. */
  readonly pairingOffer: PairingOfferView | null;
  /**
   * One card per request ID, in the order each was first received, each as its latest `Card` or
   * `CardUpdate` gave it. The first snapshot after a connect clears them; after Reset the cards
   * of the earlier generation stay.
   */
  readonly cards: readonly RequestCard[];
  /** When the idle session expires unless the cashier stays signed in; null with no warning. */
  readonly sessionExpiresAt: EpochMs | null;
  /**
   * The server's clock minus this browser's, from the last snapshot: add it to the browser's time
   * before comparing it with any time the server sent. Zero before the first snapshot.
   */
  readonly serverClockOffsetMs: number;
  /**
   * The latest commands sent through `send`, oldest first, at most `MAX_RECENT_COMMANDS`.
   * `CardRendered` and the client's own `Heartbeat` are not listed.
   */
  readonly recent: readonly SentCommand[];
  /** The reason of the last `Error` the server sent on this connection, or null. */
  readonly serverError: ServerErrorReason | null;
}

export interface RegisterActions {
  /** Asks the server for a new lane and connects to it. Does nothing unless the phase is `noLane` or `ended`. */
  openLane(start: LaneStart): void;
  /**
   * Sends one command with a new action ID and returns that ID. Returns null and sends nothing
   * unless the phase is `live`.
   */
  send(command: CommandDraft): ActionId | null;
}

/** What `useRegister` returns. */
export interface RegisterController {
  readonly view: RegisterView;
  readonly actions: RegisterActions;
}

/** What every panel of the register screen receives. */
export interface PanelProps {
  readonly view: RegisterView;
  readonly actions: RegisterActions;
}

/** A panel of the register screen. */
export type Panel = (props: PanelProps) => ReactNode;

/** The view before anything happened: no lane, no basket, nothing sent. */
export const INITIAL_VIEW: RegisterView = Object.freeze({
  phase: 'noLane',
  laneError: null,
  lane: null,
  basket: null,
  catalog: Object.freeze([]),
  pairing: null,
  pairingOffer: null,
  cards: Object.freeze([]),
  sessionExpiresAt: null,
  serverClockOffsetMs: 0,
  recent: Object.freeze([]),
  serverError: null,
});
