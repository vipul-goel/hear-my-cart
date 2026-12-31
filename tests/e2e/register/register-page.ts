import {
  ActionIdSchema,
  CashierCommandSchema,
  LaneLabelSchema,
  ServerEventSchema,
  type ActionId,
  type CashierCommand,
  type CommandResult,
  type LaneLabel,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import type { BrowserContext, Locator, Page, WebSocket as PageSocket } from '@playwright/test';

import { expect } from '../../support/browser.js';
import { SAMPLE_ITEMS, SAMPLE_TOTAL_PAISE, rupees, type DemoItem } from './demo-data.js';

/*
 * One register page in a browser context of its own, with what the register tests need to see and
 * do: the page's sections by their headings, its cards, the frames its sockets carried in each
 * direction, and a way to send a frame on the page's own socket.
 *
 * The frames are recorded from outside the page, through the browser, from the first socket on.
 * Sending a frame uses the socket the page itself opened, with its own cookie and origin: an init
 * script records each WebSocket the page makes, and changes nothing else about it.
 */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A command as the page's controls send it, without its action ID. */
export type CommandDraft = DistributiveOmit<CashierCommand, 'actionId'>;

/** A server event of one type. */
export type EventOf<K extends ServerEvent['type']> = Extract<ServerEvent, { type: K }>;

/** A command of one type. */
export type CommandOf<K extends CashierCommand['type']> = Extract<CashierCommand, { type: K }>;

/** The register's sections, by their level-two headings, in screen order. */
export type SectionName =
  | 'Lane'
  | 'Pairing'
  | 'Catalog'
  | 'Basket'
  | 'Discounts'
  | 'Total'
  | 'Requests'
  | 'Checkout'
  | 'Earlier requests';

/** The connection phase as the Lane section words it. */
export const PHASE_TEXT = Object.freeze({
  noLane: 'No lane is open.',
  opening: 'Opening a lane.',
  connecting: 'Connecting to the lane.',
  live: 'Connected. The screen shows the current basket.',
  reconnecting: 'Connection lost. Reconnecting; what is shown may be out of date.',
  ended: 'The session ended. Open a new lane to continue.',
});

/** The ID of the register's live region. */
export const ANNOUNCER_ID = 'register-announcements';

/** How long a wait for a frame lasts by default, in milliseconds. */
export const FRAME_WAIT_MS = 15_000;

/*
 * The page side: an init script that records the page's sockets
 */

/** How one of the page's sockets closed, as the page saw it. */
export interface PageSocketClose {
  /** Which of the page's sockets, counting from 0 in the order the page made them. */
  readonly socket: number;
  readonly code: number;
  readonly reason: string;
}

declare global {
  interface Window {
    /** Every WebSocket the page made, in order. Set by `trackPageSockets`. */
    __registerSockets?: WebSocket[];
    /** How each of them closed, in the order they closed. Set by `trackPageSockets`. */
    __registerSocketCloses?: PageSocketClose[];
  }
}

/**
 * Runs in the page before any page script, through `BrowserContext.addInitScript`. It keeps every
 * WebSocket the page makes, and how each one closed. Each socket is the browser's own; the class
 * adds nothing to what it does.
 */
export function trackPageSockets(): void {
  const Native = window.WebSocket;
  const sockets: WebSocket[] = [];
  const closes: PageSocketClose[] = [];
  class TrackedWebSocket extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      const socket = sockets.length;
      sockets.push(this);
      this.addEventListener('close', (event) => {
        closes.push({ socket, code: event.code, reason: event.reason });
      });
    }
  }
  window.__registerSockets = sockets;
  window.__registerSocketCloses = closes;
  window.WebSocket = TrackedWebSocket;
}

/*
 * Frames
 */

/** One frame one of the page's sockets carried. */
export interface SocketFrame {
  /** `sent` by the page to the server, or `received` by the page from the server. */
  readonly direction: 'sent' | 'received';
  /** Which of the page's sockets carried it, counting from 0 in the order they opened. */
  readonly socket: number;
  /** The frame's text; a binary frame is given as `<binary>`. */
  readonly text: string;
  /** The frame as a server event, when it is one that passes the protocol's schema; else null. */
  readonly event: ServerEvent | null;
  /** The frame as a command, when it is one that passes the protocol's schema; else null. */
  readonly command: CashierCommand | null;
}

/** Options of a wait for a frame. */
export interface FrameWaitOptions {
  /** Look only at frames from this index of the log on: a `mark()` taken earlier. Default 0. */
  readonly since?: number;
  /** Default FRAME_WAIT_MS. */
  readonly timeout?: number;
  /** Said when the wait fails. */
  readonly message?: string;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function frameOf(
  direction: 'sent' | 'received',
  socket: number,
  payload: string | Buffer,
): SocketFrame {
  if (typeof payload !== 'string') {
    return { direction, socket, text: '<binary>', event: null, command: null };
  }
  const json = parseJson(payload);
  const event = direction === 'received' ? ServerEventSchema.safeParse(json) : null;
  const command = direction === 'sent' ? CashierCommandSchema.safeParse(json) : null;
  return {
    direction,
    socket,
    text: payload,
    event: event?.success === true ? event.data : null,
    command: command?.success === true ? command.data : null,
  };
}

/**
 * Every frame of every register socket of one page, in the order the browser reported them. It
 * must be made before the page opens its first socket.
 *
 * When a test routes the page's socket through `page.routeWebSocket` and `connectToServer`, the
 * log holds the frames as the server sent them, before the route changed them: a test that
 * changes or adds frames on their way to the page records what its route sends.
 */
export class FrameLog {
  readonly #frames: SocketFrame[] = [];
  #sockets = 0;
  #closed = 0;

  constructor(page: Page) {
    page.on('websocket', (socket) => {
      this.#watch(socket);
    });
  }

  #watch(socket: PageSocket): void {
    const index = this.#sockets;
    this.#sockets += 1;
    socket.on('framesent', ({ payload }) => {
      this.#frames.push(frameOf('sent', index, payload));
    });
    socket.on('framereceived', ({ payload }) => {
      this.#frames.push(frameOf('received', index, payload));
    });
    socket.on('close', () => {
      this.#closed += 1;
    });
  }

  /** Every frame so far. */
  get all(): readonly SocketFrame[] {
    return this.#frames;
  }

  /** How many sockets the page has opened. */
  get socketCount(): number {
    return this.#sockets;
  }

  /**
   * How many of them the browser reported closed. A socket that goes away because its page
   * navigates elsewhere may never be reported. `RegisterPage.socketCloses()` gives the closes the
   * current document saw, with their codes.
   */
  get closedCount(): number {
    return this.#closed;
  }

  /** The index the next frame will have: pass it as `since` to look only at later frames. */
  mark(): number {
    return this.#frames.length;
  }

  /** The frames from index `since` on. */
  since(since = 0): readonly SocketFrame[] {
    return this.#frames.slice(since);
  }

  /** The server events the page received from index `since` on, in order. */
  events(since = 0): ServerEvent[] {
    return this.since(since).flatMap((frame) => (frame.event === null ? [] : [frame.event]));
  }

  /** The server events of one type the page received from index `since` on. */
  eventsOf<K extends ServerEvent['type']>(type: K, since = 0): EventOf<K>[] {
    return this.events(since).filter((event): event is EventOf<K> => event.type === type);
  }

  /** The commands the page sent from index `since` on, in order. Invalid frames are left out. */
  commands(since = 0): CashierCommand[] {
    return this.since(since).flatMap((frame) => (frame.command === null ? [] : [frame.command]));
  }

  /** The commands of one type the page sent from index `since` on. */
  commandsOf<K extends CashierCommand['type']>(type: K, since = 0): CommandOf<K>[] {
    return this.commands(since).filter((command): command is CommandOf<K> => command.type === type);
  }

  /** The text of every frame the page received from index `since` on. */
  receivedTexts(since = 0): string[] {
    return this.since(since)
      .filter((frame) => frame.direction === 'received')
      .map((frame) => frame.text);
  }

  /**
   * Waits until a frame from `since` on gives a value through `select`, and returns the first
   * such value. Fails after the timeout.
   */
  async waitFor<T>(
    select: (frame: SocketFrame) => T | undefined,
    options: FrameWaitOptions = {},
  ): Promise<T> {
    const since = options.since ?? 0;
    let found: T | undefined;
    await expect
      .poll(
        () => {
          for (const frame of this.#frames.slice(since)) {
            const value = select(frame);
            if (value !== undefined) {
              found = value;
              return true;
            }
          }
          return false;
        },
        {
          timeout: options.timeout ?? FRAME_WAIT_MS,
          message: options.message ?? 'waiting for a register socket frame',
        },
      )
      .toBe(true);
    if (found === undefined) throw new Error('The awaited frame was not kept.');
    return found;
  }

  /** Waits for a server event of one type, from `since` on, that meets `predicate`. */
  waitForEvent<K extends ServerEvent['type']>(
    type: K,
    predicate: (event: EventOf<K>) => boolean = () => true,
    options: FrameWaitOptions = {},
  ): Promise<EventOf<K>> {
    return this.waitFor<EventOf<K>>(
      (frame) => {
        const event = frame.event;
        if (event === null || event.type !== type) return undefined;
        const typed = event as EventOf<K>;
        return predicate(typed) ? typed : undefined;
      },
      { message: `waiting for a ${type} frame from the server`, ...options },
    );
  }

  /** Waits for a command of one type, from `since` on, that the page sent and meets `predicate`. */
  waitForCommand<K extends CashierCommand['type']>(
    type: K,
    predicate: (command: CommandOf<K>) => boolean = () => true,
    options: FrameWaitOptions = {},
  ): Promise<CommandOf<K>> {
    return this.waitFor<CommandOf<K>>(
      (frame) => {
        const command = frame.command;
        if (command === null || command.type !== type) return undefined;
        const typed = command as CommandOf<K>;
        return predicate(typed) ? typed : undefined;
      },
      { message: `waiting for the page to send ${type}`, ...options },
    );
  }

  /** Waits for the server's `Ack` of one action and returns its result. */
  async ackOf(actionId: ActionId, options: FrameWaitOptions = {}): Promise<CommandResult> {
    const ack = await this.waitForEvent('Ack', (event) => event.actionId === actionId, {
      message: `waiting for the Ack of action ${actionId}`,
      ...options,
    });
    return ack.result;
  }

  /** The `Ack`s of one action received so far: a repeated action ID still gets one per send. */
  acksOf(actionId: ActionId, since = 0): EventOf<'Ack'>[] {
    return this.eventsOf('Ack', since).filter((event) => event.actionId === actionId);
  }
}

/*
 * The register page
 */

let actionCount = 0;

/** A new action ID no other test action uses: the protocol's opaque ID alphabet, at most 64. */
export function newActionId(): ActionId {
  actionCount += 1;
  const random = Math.random().toString(36).slice(2, 12);
  return ActionIdSchema.parse(`test-${String(actionCount)}-${random}`);
}

/** How a register lane starts: with an empty basket, or with the sample lines loaded. */
export type LaneStart = 'empty' | 'sample';

/** A register page in its own browser context. Make one with the `openRegister` fixture. */
export class RegisterPage {
  readonly context: BrowserContext;
  readonly page: Page;
  /** Every frame of the page's register sockets, from the first one on. */
  readonly frames: FrameLog;

  constructor(context: BrowserContext, page: Page) {
    this.context = context;
    this.page = page;
    this.frames = new FrameLog(page);
  }

  /*
   * Navigation and lanes
   */

  /** Loads the register page and waits for its heading. */
  async goto(): Promise<void> {
    await this.page.goto('/');
    await expect(
      this.page.getByRole('heading', { level: 1, name: 'Hear My Cart register' }),
    ).toBeVisible();
  }

  /** Reloads the page, as a cashier would: the page then reconnects with its cookie. */
  async reload(): Promise<void> {
    await this.page.reload();
    await expect(
      this.page.getByRole('heading', { level: 1, name: 'Hear My Cart register' }),
    ).toBeVisible();
  }

  /**
   * Opens a new lane from the Lane section, loading the page first if it is blank, and waits for
   * the lane to be live: with the four sample lines and the sample total for `sample`, or with an
   * empty basket for `empty`. Returns the lane label the page shows.
   */
  async startLane(start: LaneStart = 'sample'): Promise<LaneLabel> {
    if (this.page.url() === 'about:blank') await this.goto();
    const lane = this.section('Lane');
    const button = lane.getByRole('button', {
      name: start === 'empty' ? 'Start empty' : 'Load sample',
      exact: true,
    });
    await expect(button).toBeEnabled();
    await button.click();
    await this.expectLive();
    const label = await this.laneLabel();
    if (start === 'sample') {
      for (const item of SAMPLE_ITEMS) {
        await expect(this.lineQuantity(item)).toHaveText(String(item.sampleQuantity));
      }
      await expect(this.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);
    } else {
      await expect(this.section('Basket').getByText('The basket is empty.')).toBeVisible();
    }
    return label;
  }

  /** Waits until the Lane section says the lane is live. */
  async expectLive(): Promise<void> {
    await expect(this.section('Lane').getByText(PHASE_TEXT.live, { exact: true })).toBeVisible();
  }

  /** The lane label the Lane section shows. */
  async laneLabel(): Promise<LaneLabel> {
    const label = this.section('Lane')
      .locator('p', { hasText: /^Lane label:/ })
      .locator('strong');
    await expect(label).toHaveCount(1);
    return LaneLabelSchema.parse(await label.innerText());
  }

  /*
   * Sections and controls
   */

  /** One of the register's sections, by its heading. */
  section(name: SectionName): Locator {
    return this.page.getByRole('region', { name, exact: true });
  }

  /** The register's live region. */
  announcer(): Locator {
    return this.page.locator(`#${ANNOUNCER_ID}`);
  }

  /** The text in the live region now. */
  async announcement(): Promise<string> {
    return (await this.announcer().textContent()) ?? '';
  }

  /** The Scan button of a catalog item. */
  scanButton(item: DemoItem): Locator {
    return this.section('Catalog').getByRole('button', { name: `Scan ${item.label}` });
  }

  /** The basket table's row of an item's line. */
  basketRow(item: DemoItem): Locator {
    return this.section('Basket')
      .getByRole('row')
      .filter({ has: this.page.getByRole('rowheader', { name: item.name, exact: true }) });
  }

  /** The quantity the basket table shows for an item's line. */
  lineQuantity(item: DemoItem): Locator {
    return this.basketRow(item).locator('.line-quantity');
  }

  /** The quantity field of an item's line. */
  quantityField(item: DemoItem): Locator {
    return this.section('Basket').getByRole('spinbutton', {
      name: `New quantity of ${item.label}`,
    });
  }

  /** The Set quantity button of an item's line. */
  setQuantityButton(item: DemoItem): Locator {
    return this.section('Basket').getByRole('button', {
      name: `Set quantity of ${item.label}`,
      exact: true,
    });
  }

  /** The Remove button of an item's line. */
  removeButton(item: DemoItem): Locator {
    return this.section('Basket').getByRole('button', {
      name: `Remove ${item.label}`,
      exact: true,
    });
  }

  /**
   * The cashier sets an item's line to `quantity` (1 to 99) from the Basket section, as a cashier
   * would: types it in the line's field and presses Set quantity. Waits until the table shows it.
   */
  async setLineQuantity(item: DemoItem, quantity: number): Promise<void> {
    await this.quantityField(item).fill(String(quantity));
    await this.setQuantityButton(item).click();
    await expect(this.lineQuantity(item)).toHaveText(String(quantity));
  }

  /** The "Running total: …" line. */
  runningTotal(): Locator {
    return this.section('Total').getByText(/^Running total:/);
  }

  /** The "Basket state: …" line. */
  basketState(): Locator {
    return this.section('Total').getByText(/^Basket state:/);
  }

  /** A button of the Checkout section, by the start of its text (Ready, End or Reset). */
  checkoutButton(name: 'Ready for review' | 'End' | 'Reset'): Locator {
    return this.section('Checkout').getByRole('button', {
      name: new RegExp(`^${name}`),
    });
  }

  /** The Checkout section's status region, which gives the reason a Ready, End or Reset was refused. */
  checkoutStatus(): Locator {
    return this.section('Checkout').getByRole('status');
  }

  /*
   * Pairing
   */

  /** The six digits of the code the Pairing section shows; fails while none is shown. */
  async pairingCode(): Promise<string> {
    const line = this.section('Pairing').getByText(/^Code:/);
    await expect(line).toBeVisible();
    const digits = (await line.innerText()).replace(/\D/g, '');
    if (!/^\d{6}$/.test(digits)) throw new Error('The Pairing section shows no six-digit code.');
    return digits;
  }

  /** Presses Issue code (or Issue new code) and returns the code the page then shows. */
  async issueCode(): Promise<string> {
    await this.section('Pairing')
      .getByRole('button', { name: /^Issue (new )?code$/ })
      .click();
    return this.pairingCode();
  }

  /*
   * Request cards
   */

  /**
   * Every card in the Requests section, in the order they arrived: the newest request, open or just
   * closed, and before it any older one that is still open.
   */
  cards(): Locator {
    return this.section('Requests').getByRole('listitem');
  }

  /** The entries of the Earlier requests section, one for each request there, newest first. */
  earlierRequests(): Locator {
    return this.section('Earlier requests').getByRole('listitem');
  }

  /** The card of an item in the Requests section, by the item and size in its heading. */
  card(item: DemoItem | string): Locator {
    const label = typeof item === 'string' ? item : item.label;
    return this.cards().filter({
      has: this.page.getByRole('heading', { level: 3, name: label, exact: true }),
    });
  }

  /** The status a card gives in words. */
  cardStatus(card: Locator): Locator {
    return card
      .locator('div')
      .filter({ has: this.page.locator('dt', { hasText: /^Status$/ }) })
      .locator('dd');
  }

  /** What a card says was asked, in words. */
  cardRequest(card: Locator): Locator {
    return card
      .locator('div')
      .filter({ has: this.page.locator('dt', { hasText: /^Request$/ }) })
      .locator('dd');
  }

  /** A card's control, by the start of its visible label, for example "Check with shopper". */
  cardButton(card: Locator, label: string): Locator {
    return card.getByRole('button', { name: new RegExp(`^${escapeRegExp(label)}`) });
  }

  /** The unresolved markers at the top of the Requests section: one line per open request. */
  unresolvedMarkers(): Locator {
    return this.section('Requests').locator('p', { hasText: /^Unresolved request:/ });
  }

  /** The chime setting, which stands in no section, between Checkout and Earlier requests. */
  chimeCheckbox(): Locator {
    return this.page.getByRole('checkbox', {
      name: 'Play a chime when a new request arrives',
    });
  }

  /*
   * The page's own socket
   */

  /**
   * Sends `text` as one frame on the page's newest open register socket: the socket the page
   * itself opened, with its cookie and origin. Fails when the page has no open socket.
   */
  async sendRaw(text: string): Promise<void> {
    await this.page.evaluate((frame) => {
      const open = (window.__registerSockets ?? []).filter(
        (socket) => socket.readyState === WebSocket.OPEN,
      );
      const socket = open.at(-1);
      if (socket === undefined) throw new Error('The page has no open register socket.');
      socket.send(frame);
    }, text);
  }

  /**
   * Sends a command on the page's own socket with a new action ID, and returns the ID. Use
   * `sendUnchecked` for a frame the protocol does not allow.
   */
  async send(command: CommandDraft): Promise<ActionId> {
    const actionId = newActionId();
    await this.sendRaw(JSON.stringify({ ...command, actionId }));
    return actionId;
  }

  /**
   * Sends any object as a frame on the page's own socket, with a new action ID unless it has one,
   * and returns the action ID it carries. Nothing checks the object.
   */
  async sendUnchecked(fields: Readonly<Record<string, unknown>>): Promise<ActionId> {
    const given = ActionIdSchema.safeParse(fields.actionId);
    const actionId = given.success ? given.data : newActionId();
    await this.sendRaw(JSON.stringify({ ...fields, actionId }));
    return actionId;
  }

  /**
   * Proof that the server has received and read every frame the page sent before this call: a
   * Heartbeat sent on the page's own socket, and its Ack. Frames on one socket are read in order,
   * and a frame that is refused is answered at once, so anything sent earlier has been read when
   * this returns. A command that waits in the register's queue may still be running: wait for its
   * own Ack for that.
   */
  async sync(): Promise<void> {
    const actionId = await this.send({ type: 'Heartbeat' });
    await this.frames.ackOf(actionId);
  }

  /** How each of the page's sockets closed so far, as the page saw it. */
  async socketCloses(): Promise<PageSocketClose[]> {
    return this.page.evaluate(() => [...(window.__registerSocketCloses ?? [])]);
  }

  /*
   * Keyboard
   */

  /**
   * Moves focus to the first tab stop of the page (the skip link), then presses Tab until
   * `target` has focus. Returns the number of presses; fails after `maxPresses`.
   */
  async tabFromTopTo(target: Locator, maxPresses = 200): Promise<number> {
    await expect(target).toBeVisible();
    await this.page.getByRole('link', { name: 'Skip to main content' }).focus();
    return this.tabTo(target, maxPresses);
  }

  /** Presses Tab from where focus is now until `target` has focus; fails after `maxPresses`. */
  async tabTo(target: Locator, maxPresses = 200): Promise<number> {
    await expect(target).toBeVisible();
    for (let presses = 1; presses <= maxPresses; presses += 1) {
      await this.page.keyboard.press('Tab');
      if (await target.evaluate((element) => element === document.activeElement)) return presses;
    }
    throw new Error(`Tab did not reach the control within ${String(maxPresses)} presses.`);
  }

  /** Whether `target` has focus now. */
  async hasFocus(target: Locator): Promise<boolean> {
    return target.evaluate((element) => element === document.activeElement);
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
