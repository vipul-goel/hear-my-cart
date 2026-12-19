import { randomUUID } from 'node:crypto';

import {
  ActionIdSchema,
  CashierCommandSchema,
  CreateLaneResponseSchema,
  DEMO_LANES_PATH,
  QuantitySchema,
  REGISTER_EVENTS_PATH,
  ServerEventSchema,
  SkuSchema,
  type ActionId,
  type Basket,
  type CashierCommand,
  type CommandResult,
  type Event,
  type LaneLabel,
  type Line,
  type RequestCard,
  type RequestId,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import type { RegisterServices } from '@hear-my-cart/server/services';
import WebSocket from 'ws';

import { ITEMS, type DemoItem } from '../../../e2e/register/demo-data.js';
import { RegisterScreen, type FrameOf } from './screen.js';

/*
 * A cashier as a browser is: a session cookie from the lane request, a register socket that carries
 * it, and a screen built from that socket's frames alone (screen.ts). A cashier acts only by sending
 * a command on the socket, with a fresh action ID and the generation and versions its own screen
 * shows.
 */

/** What the cashier needs of the world it works in. `World` provides it. */
export interface RegisterHost {
  /** The address the register page is served from, such as `http://127.0.0.1:<port>`. */
  readonly registerOrigin: string;
  readonly services: RegisterServices;
  waitFor(done: () => boolean, awaited: string): Promise<void>;
  settle(): Promise<void>;
}

type WithoutActionId<C> = C extends CashierCommand ? Omit<C, 'actionId'> : never;

/** A command before it is sent: the protocol's command without its action ID. */
export type RegisterCommand = WithoutActionId<CashierCommand>;

/** One frame a register socket received. `connection` counts that tab's connections from 1. */
export interface ReceivedFrame {
  readonly connection: number;
  readonly frame: ServerEvent;
}

/** The close code and reason of a register socket. */
export interface RegisterClose {
  readonly code: number;
  readonly reason: string;
}

/** One command sent on a register socket, whose answer has not been awaited yet. */
export interface PostedAction {
  readonly actionId: ActionId;
  readonly command: RegisterCommand;
  /** The answer to this very send, or null while it has none. */
  result(): CommandResult | null;
  /**
   * Waits for the answer without moving the time. While a delay fault holds the answer, let the
   * time pass first, or this fails at its deadline.
   */
  done(): Promise<CommandResult>;
}

const OPEN_STATUSES: ReadonlySet<RequestCard['status']> = new Set([
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
  'APPROVED_PENDING',
  'UNCERTAIN',
]);

/** True while the request of this card can still change. */
export function isOpenCard(card: RequestCard): boolean {
  return OPEN_STATUSES.has(card.status);
}

function websocketUrl(origin: string): string {
  return `${origin.replace(/^http/, 'ws')}${REGISTER_EVENTS_PATH}`;
}

/** One browser tab of a cashier: one register socket at a time, and what its screen shows. */
export class RegisterTab {
  /** How failures name this tab, for example "Lane 4815". */
  readonly name: string;
  /**
   * `auto`: the tab reports each QUEUED card it was sent, as the page does once it has painted it,
   * when the world next settles. `manual`: only `rendered` reports one.
   */
  receipts: 'auto' | 'manual' = 'auto';

  readonly #host: RegisterHost;
  readonly #cookie: string;
  #socket: WebSocket | null = null;
  #connection = 0;
  #close: RegisterClose | null = null;
  readonly #received: ReceivedFrame[] = [];
  readonly #sent: { readonly connection: number; readonly command: CashierCommand }[] = [];
  readonly #violations: string[] = [];
  #unpainted: RequestCard[] = [];
  #pings = 0;
  readonly #screen = new RegisterScreen();

  constructor(host: RegisterHost, name: string, cookie: string) {
    this.#host = host;
    this.name = name;
    this.#cookie = cookie;
  }

  /* What the tab holds */

  /** Every frame this tab received, parsed, over all its connections. */
  received(): readonly ReceivedFrame[] {
    return [...this.#received];
  }

  /** Every frame of one type this tab received, oldest first. */
  framesOf<T extends ServerEvent['type']>(type: T): FrameOf<T>[] {
    return this.#received
      .map(({ frame }) => frame)
      .filter((frame): frame is FrameOf<T> => frame.type === type);
  }

  /** Every command this tab sent, receipts and heartbeats included, oldest first. */
  sent(): readonly CashierCommand[] {
    return this.#sent.map(({ command }) => command);
  }

  /** Frames that do not parse, deltas that do not chain and totals that do not add up. */
  violations(): readonly string[] {
    return [
      ...this.#violations,
      ...this.#screen.problems.map((problem) => `${this.name}: ${problem}`),
    ];
  }

  /** True while the register socket is open. */
  get connected(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  /** How the last connection closed; null while it is open. 4001 means the session ended. */
  get closed(): RegisterClose | null {
    return this.#close;
  }

  /* The screen */

  /** The bill as the screen shows it, from Snapshot and Delta frames alone. */
  bill(): Basket {
    const { basket } = this.#screen;
    if (basket === null) throw new Error(`${this.name} shows no bill.`);
    return basket;
  }

  /** The quantity of an item on the screen, over its lines. */
  quantityOf(item: DemoItem): number {
    return this.bill()
      .lines.filter((line) => line.sku === item.sku)
      .reduce((sum, line) => sum + line.quantity, 0);
  }

  /** The line of an item that is on the bill now. Throws when the screen shows none. */
  line(item: DemoItem): Line {
    const line = this.bill().lines.find(({ sku, quantity }) => sku === item.sku && quantity > 0);
    if (line === undefined) throw new Error(`${this.name} shows no line for ${item.label}.`);
    return line;
  }

  /** The cards on the screen: one per request ID, each at its highest version, oldest first. */
  cards(): readonly RequestCard[] {
    return [...this.#screen.cards.values()];
  }

  /** The newest card on the screen, open or closed. Throws when there is none. */
  card(): RequestCard {
    const card = this.cards().at(-1);
    if (card === undefined) throw new Error(`${this.name} shows no card.`);
    return card;
  }

  /** How many `Card` and how many `CardUpdate` frames this tab was sent for a request ID. */
  cardFrames(requestId: RequestId): { readonly cards: number; readonly updates: number } {
    return {
      cards: this.framesOf('Card').filter(({ card }) => card.requestId === requestId).length,
      updates: this.framesOf('CardUpdate').filter(({ card }) => card.requestId === requestId)
        .length,
    };
  }

  /** The pairing state on the screen: its status, the code while one is issued, the void reason. */
  pairing(): FrameOf<'PairingState'> | null {
    return this.#screen.pairing;
  }

  /** The code on the screen. Throws when none is issued. */
  code(): string {
    const code = this.#screen.pairing?.code ?? null;
    if (code === null) throw new Error(`${this.name} shows no code.`);
    return code;
  }

  /** The pending caller on the screen, or null. */
  offer(): FrameOf<'PairingOffer'> | null {
    return this.#screen.offer;
  }

  /** When the idle session expires, while the screen shows the warning; otherwise null. */
  sessionExpiresAt(): number | null {
    return this.#screen.sessionExpiresAt;
  }

  /* The connection */

  /** Opens the register socket with the session cookie and waits for the first snapshot. */
  async connect(): Promise<void> {
    if (!(await this.tryConnect())) {
      throw new Error(`${this.name} was refused with close code ${String(this.#close?.code)}.`);
    }
  }

  /** As `connect`, and false when the server closes the socket with no snapshot: see `closed`. */
  async tryConnect(): Promise<boolean> {
    if (this.connected) throw new Error(`${this.name} is already connected.`);
    this.#open();
    const connection = this.#connection;
    const hasSnapshot = (): boolean =>
      this.#received.some(
        (entry) => entry.connection === connection && entry.frame.type === 'Snapshot',
      );
    await this.#host.waitFor(
      () => hasSnapshot() || this.#close !== null,
      `the first snapshot of ${this.name}`,
    );
    return hasSnapshot();
  }

  /** Closes the register socket, as a closed tab or a lost network does, and settles. */
  async disconnect(): Promise<void> {
    const socket = this.#socket;
    if (socket === null || !this.connected) throw new Error(`${this.name} is not connected.`);
    socket.close();
    await this.#host.waitFor(() => this.#close !== null, `${this.name} to disconnect`);
    await this.#host.settle();
  }

  /** Drops the socket at once, for the end of a test. */
  terminate(): void {
    this.#socket?.terminate();
  }

  #open(): void {
    this.#connection += 1;
    this.#close = null;
    this.#screen.connecting();
    this.#unpainted = [];
    const connection = this.#connection;
    const { registerOrigin } = this.#host;
    const socket = new WebSocket(websocketUrl(registerOrigin), {
      origin: registerOrigin,
      headers: { cookie: this.#cookie },
      perMessageDeflate: false,
    });
    this.#socket = socket;
    socket.on('message', (data: Buffer) => {
      this.#receive(connection, data.toString('utf8'));
    });
    socket.on('close', (code, reason) => {
      this.#close = { code, reason: reason.toString('utf8') };
    });
    socket.on('error', (error) => {
      this.#violations.push(`${this.name}: the socket failed: ${error.message}`);
    });
  }

  /** Resolves once the server has read what this tab sent and its frames before that arrived. */
  async sync(): Promise<void> {
    const socket = this.#socket;
    if (socket === null || !this.connected) return;
    this.#pings += 1;
    const payload = `tab-${String(this.#pings)}`;
    let answered = false;
    const onPong = (data: Buffer): void => {
      if (data.toString('utf8') === payload) answered = true;
    };
    socket.on('pong', onPong);
    socket.ping(payload);
    await this.#host.waitFor(
      () => answered || this.#close !== null,
      `${this.name} to have its frames read`,
    );
    socket.off('pong', onPong);
  }

  #receive(connection: number, text: string): void {
    let frame: ServerEvent;
    try {
      frame = ServerEventSchema.parse(JSON.parse(text));
    } catch {
      this.#violations.push(`${this.name}: a frame that is not of the protocol`);
      return;
    }
    this.#received.push({ connection, frame });
    this.#screen.receive(frame);
    if (this.receipts === 'manual') return;
    if (frame.type !== 'Card' && frame.type !== 'CardUpdate') return;
    if (frame.card.status === 'QUEUED') this.#unpainted.push(frame.card);
  }

  /* Sending */

  /**
   * Sends a command and does not wait for its answer: for races, double clicks and answers a delay
   * fault holds. Give `actionId` to send an action a second time under the ID it already has.
   */
  post(command: RegisterCommand, options: { readonly actionId?: ActionId } = {}): PostedAction {
    const actionId =
      options.actionId ?? ActionIdSchema.parse(`a${randomUUID().replaceAll('-', '')}`);
    const connection = this.#connection;
    const full = CashierCommandSchema.parse({ ...command, actionId });
    const earlier = this.#sent.filter(
      (sent) => sent.connection === connection && sent.command.actionId === actionId,
    ).length;
    this.#write(JSON.stringify(full));
    this.#sent.push({ connection, command: full });
    const result = (): CommandResult | null =>
      this.#received
        .filter((entry) => entry.connection === connection)
        .flatMap(({ frame }) =>
          frame.type === 'Ack' && frame.actionId === actionId ? [frame.result] : [],
        )[earlier] ?? null;
    const what = `the answer to ${command.type} of ${this.name}`;
    const done = async (): Promise<CommandResult> => {
      await this.#host.waitFor(() => result() !== null, what);
      const answer = result();
      if (answer === null) throw new Error(`There is no answer: ${what}.`);
      return answer;
    };
    return { actionId, command, result, done };
  }

  /** Sends a command, waits for its answer, settles the world and gives the answer. */
  async act(command: RegisterCommand): Promise<CommandResult> {
    const result = await this.post(command).done();
    await this.#host.settle();
    return result;
  }

  /** Sends any text as one frame. One that is not a command gets an `Error` frame and no answer. */
  sendRaw(text: string): void {
    this.#write(text);
  }

  #write(text: string): void {
    const socket = this.#socket;
    if (socket === null || !this.connected) throw new Error(`${this.name} is not connected.`);
    socket.send(text);
  }

  /** Reports every card waiting to be reported, as the page does after painting. */
  flushReceipts(): number {
    const painted = this.#unpainted;
    this.#unpainted = [];
    if (!this.connected) return 0;
    for (const card of painted) this.post(this.commands.cardRendered(card));
    return painted.length;
  }

  /**
   * The command each control of the page would send now, with the generation, line version and
   * request version this screen shows: for `post`, or to keep and send once they are out of date.
   */
  readonly commands = Object.freeze({
    scan: (item: DemoItem): RegisterCommand => ({
      type: 'Scan',
      generation: this.bill().generation,
      sku: SkuSchema.parse(item.sku),
    }),
    setQuantity: (item: DemoItem, quantity: number): RegisterCommand => {
      const { lineId, version } = this.line(item);
      return {
        type: 'SetQuantity',
        generation: this.bill().generation,
        lineId,
        expectedLineVersion: version,
        absoluteQuantity: QuantitySchema.parse(quantity),
      };
    },
    applyRiceOffer: (): RegisterCommand => {
      const { lineId, version } = this.line(ITEMS.rice);
      return {
        type: 'ApplyRiceOffer',
        generation: this.bill().generation,
        lineId,
        expectedLineVersion: version,
      };
    },
    issueCode: (): RegisterCommand => ({
      type: 'IssueCode',
      generation: this.bill().generation,
    }),
    acceptPair: (): RegisterCommand => ({ type: 'AcceptPair', ...this.#pending() }),
    rejectPair: (): RegisterCommand => ({ type: 'RejectPair', ...this.#pending() }),
    cardRendered: (card = this.card()): RegisterCommand => ({
      type: 'CardRendered',
      ...bindingOf(card),
    }),
    applyRequest: (card = this.card()): RegisterCommand => ({
      type: 'ApplyRequest',
      ...bindingOf(card),
    }),
    discuss: (card = this.card()): RegisterCommand => ({ type: 'Discuss', ...bindingOf(card) }),
    decline: (card = this.card()): RegisterCommand => ({ type: 'Decline', ...bindingOf(card) }),
    closeReview: (card = this.card()): RegisterCommand => ({
      type: 'CloseReview',
      ...bindingOf(card),
    }),
    ready: (): RegisterCommand => ({ type: 'Ready', generation: this.bill().generation }),
    end: (): RegisterCommand => {
      const { generation, state } = this.bill();
      if (state === 'CLOSED') throw new Error(`${this.name} shows a closed bill: End is off.`);
      return { type: 'End', generation, state };
    },
    reset: (): RegisterCommand => ({ type: 'Reset', generation: this.bill().generation }),
    loadSample: (): RegisterCommand => ({
      type: 'LoadSample',
      generation: this.bill().generation,
    }),
    extendSession: (): RegisterCommand => ({ type: 'ExtendSession' }),
    heartbeat: (): RegisterCommand => ({ type: 'Heartbeat' }),
  });

  #pending(): Pick<FrameOf<'PairingOffer'>, 'generation' | 'offerId'> {
    const { offer } = this.#screen;
    if (offer === null) throw new Error(`${this.name} shows no pending caller.`);
    const { generation, offerId } = offer;
    return { generation, offerId };
  }

  /* Each control of the page: sent, answered, and the world settled. */

  /** Scans one of an item. */
  scan(item: DemoItem): Promise<CommandResult> {
    return this.act(this.commands.scan(item));
  }
  /** Sets the absolute quantity of the item's line on the bill; zero removes it. */
  setQuantity(item: DemoItem, quantity: number): Promise<CommandResult> {
    return this.act(this.commands.setQuantity(item, quantity));
  }
  /** Applies the fixed offer to the rice line by hand. */
  applyRiceOffer(): Promise<CommandResult> {
    return this.act(this.commands.applyRiceOffer());
  }
  /** Issues a new code; `code()` then gives it. */
  issueCode(): Promise<CommandResult> {
    return this.act(this.commands.issueCode());
  }
  /** Accepts the pending caller on the screen. */
  acceptPair(): Promise<CommandResult> {
    return this.act(this.commands.acceptPair());
  }
  /** Rejects the pending caller on the screen. */
  rejectPair(): Promise<CommandResult> {
    return this.act(this.commands.rejectPair());
  }
  /** Reports a card as painted, by hand: late, twice, or for another card. */
  rendered(card?: RequestCard): Promise<CommandResult> {
    return this.act(this.commands.cardRendered(card));
  }
  /** Approves a card: the newest on the screen, or the one given at the version it was given. */
  approve(card?: RequestCard): Promise<CommandResult> {
    return this.act(this.commands.applyRequest(card));
  }
  /** Check with shopper. */
  discuss(card?: RequestCard): Promise<CommandResult> {
    return this.act(this.commands.discuss(card));
  }
  /** Declines a card. */
  decline(card?: RequestCard): Promise<CommandResult> {
    return this.act(this.commands.decline(card));
  }
  /** Reviewed, no change. */
  closeReview(card?: RequestCard): Promise<CommandResult> {
    return this.act(this.commands.closeReview(card));
  }
  /** Marks the basket ready. */
  ready(): Promise<CommandResult> {
    return this.act(this.commands.ready());
  }
  /** Ends the lane's checkout. */
  end(): Promise<CommandResult> {
    return this.act(this.commands.end());
  }
  /** Resets the lane: a new basket generation. */
  reset(): Promise<CommandResult> {
    return this.act(this.commands.reset());
  }
  /** Loads the sample bill. Only an untouched basket takes it. */
  loadSample(): Promise<CommandResult> {
    return this.act(this.commands.loadSample());
  }
  /** Stays signed in. */
  extendSession(): Promise<CommandResult> {
    return this.act(this.commands.extendSession());
  }
}

function bindingOf(
  card: RequestCard,
): Pick<RequestCard, 'generation' | 'requestId' | 'requestVersion'> {
  const { generation, requestId, requestVersion } = card;
  return { generation, requestId, requestVersion };
}

/** A change of the register that took effect, as the lane's own events record it. */
export type RegisterWrite = Extract<Event, { readonly kind: 'lineChanged' | 'sampleLoaded' }>;

/** A cashier at a lane of its own: the first tab, its session, its heartbeats and its writes. */
export class Cashier extends RegisterTab {
  readonly lane: LaneLabel;
  /** The session cookie, `name=value`, for a test that presents it somewhere else. */
  readonly cookie: string;
  readonly #host: RegisterHost;
  readonly #tabs: RegisterTab[] = [this];
  readonly #writes: RegisterWrite[] = [];
  readonly #lapses: string[] = [];
  #beating = true;

  private constructor(host: RegisterHost, lane: LaneLabel, cookie: string) {
    super(host, lane, cookie);
    this.#host = host;
    this.lane = lane;
    this.cookie = cookie;
    host.services.bus.subscribeLane(lane, (message) => {
      if (message.kind !== 'event') return;
      const { event } = message;
      if (event.kind === 'lineChanged' || event.kind === 'sampleLoaded') this.#writes.push(event);
      if (
        event.kind === 'sourceHealthChanged' &&
        event.payload.sourceHealth !== 'live' &&
        this.beating
      ) {
        this.#lapses.push(
          `${lane} went out of date while its cashier was sending heartbeats: move the clock with the world, or stop the heartbeats first`,
        );
      }
    });
  }

  /** Opens a lane as the page does, connects the register socket and sends the first heartbeat. */
  static async open(host: RegisterHost): Promise<Cashier> {
    const { status, lane, cookie } = await requestLane(host.registerOrigin);
    if (lane === null || cookie === null) {
      throw new Error(`The lane was refused with status ${String(status)}.`);
    }
    const cashier = new Cashier(host, lane, cookie);
    await cashier.connect();
    return cashier;
  }

  override async connect(): Promise<void> {
    await super.connect();
    await this.beat();
    await this.#host.settle();
  }

  /** Opens the same session in another tab, with a socket and a screen of its own. */
  async openTab(): Promise<RegisterTab> {
    const tab = new RegisterTab(
      this.#host,
      `${this.lane}, tab ${String(this.#tabs.length + 1)}`,
      this.cookie,
    );
    this.#tabs.push(tab);
    await tab.connect();
    await this.#host.settle();
    return tab;
  }

  /** Every tab of this session, this one first. */
  tabs(): readonly RegisterTab[] {
    return [...this.#tabs];
  }

  /** True while a connected tab sends the heartbeats. */
  get beating(): boolean {
    return this.#beating && this.#tabs.some(({ connected }) => connected);
  }

  /** One heartbeat of every connected tab, answered. Nothing once the heartbeats were stopped. */
  async beat(): Promise<void> {
    if (!this.beating) return;
    await Promise.all(
      this.#tabs
        .filter(({ connected }) => connected)
        .map(async (tab) => {
          const posted = tab.post(tab.commands.heartbeat());
          await this.#host.waitFor(
            () => posted.result() !== null || tab.closed !== null,
            `the answer to a heartbeat of ${tab.name}`,
          );
        }),
    );
  }

  /** The tabs stay connected and send no more heartbeats, so the lane goes out of date in time. */
  stopHeartbeats(): void {
    this.#beating = false;
  }

  /** The heartbeats start again, the first one now. */
  async startHeartbeats(): Promise<void> {
    this.#beating = true;
    await this.beat();
    await this.#host.settle();
  }

  /** Every change of this lane's register that took effect, oldest first: for "one write". */
  writes(): readonly RegisterWrite[] {
    return [...this.#writes];
  }

  /** The times the lane went out of date although its cashier was sending heartbeats. */
  lapses(): readonly string[] {
    return [...this.#lapses];
  }
}

/** Asks for a lane as the page does. A refusal, such as the limit of new lanes, gives its status. */
export async function requestLane(registerOrigin: string): Promise<{
  readonly status: number;
  readonly lane: LaneLabel | null;
  readonly cookie: string | null;
}> {
  const response = await fetch(`${registerOrigin}${DEMO_LANES_PATH}`, {
    method: 'POST',
    headers: { origin: registerOrigin, 'content-type': 'application/json' },
    body: '{}',
  });
  const body: unknown = await response.json();
  if (response.status !== 201) return { status: response.status, lane: null, cookie: null };
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? null;
  return { status: 201, lane: CreateLaneResponseSchema.parse(body).lane, cookie };
}
