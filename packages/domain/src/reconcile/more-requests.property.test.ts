/**
 * Seeded random checkouts with every kind of request: the cashier scans, changes and removes lines
 * and presses Ready; the shopper prepares, sends and withdraws additions, topics and requests bound
 * to a line; the cashier acknowledges, discusses, approves, declines and closes them; time passes;
 * the call ends; approved commands reach the register late and are sent again. The real basket,
 * commands, executor, ledger, request reducer and reconcile run together, and the open request is
 * reconciled after every step. Every step is checked against the rules below. The sequences are
 * the same on every run.
 */
import {
  DraftSchema,
  LINE_TOPICS,
  REQUEST_TOPICS,
  isTopicRequestStatus,
  type Basket,
  type CommandId,
  type Line,
  type RequestId,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { activeLineFor, findLine, markReady } from '../basket/index.js';
import { STANDARD_VARIANT } from '../catalog/index.js';
import type { RegisterCommand } from '../commands/index.js';
import { scene, seededContext, type Scene } from '../commands/test-support.js';
import {
  createExecutor,
  createLedger,
  createSerialQueue,
  type CommandExecutor,
  type LedgerRecord,
} from '../executor/index.js';
import { MemoryRegister } from '../executor/test-support.js';
import { createSeededRandom, type RandomSource } from '../kernel/index.js';
import {
  REQUEST_REFUSALS,
  isAddItemDraftEntry,
  isAddItemEntry,
  isLineBoundDraftEntry,
  isLineBoundEntry,
  isLineRequestEntry,
  meetsRequest,
  type CardFacts,
  type ItemNow,
  type RequestAction,
  type RequestEntry,
} from '../requests/index.js';
import {
  Driver,
  UNKNOWN_DRAFT_ID,
  commandsOf,
  effectProblems,
  effectsOf,
  entryProblems,
  type StepRecord,
} from '../requests/test-support.js';
import { reconcile } from './index.js';

const SEQUENCES = 600;
const STEPS = 160;
const SEED = 20_270_101;
/** At most this many problems are kept per rule, so a broken rule reports briefly. */
const PROBLEMS_KEPT = 12;

const RULES = [
  /** No item ever has two active lines. */
  'oneActiveLine',
  /** At most one AddItem is emitted per request, and at most one applies. */
  'addedOnce',
  /** An AddItem applies only when the item had no active line; otherwise it is itemOnBill. */
  'addedOnlyWhenAbsent',
  /** A topic never emits a command and is never approved, verified, stale or failed. */
  'topicWritesNothing',
  /** No step of the request book changes the basket or reaches the register. */
  'bookWritesNothing',
  /** A command is emitted only by an approval, one per approval, bound to the approved request. */
  'approvalOnly',
  /** A request ends VERIFIED only by a settlement, when the basket shows the matching line. */
  'verifiedBySnapshot',
  /** A draft emits nothing but its timer, and only a submit makes a request. */
  'draftEmitsNothing',
  /** A repeated command ID returns the first result, is never written again and changes nothing. */
  'replayChangesNothing',
  /** Every settlement reconcile returns is applied by the reducer's settle, and emits no command. */
  'settle',
  /** Every draft, request, card and event passes the contracts schemas. */
  'records',
  /** Every refusal is one of the named refusals. */
  'refusals',
] as const;
type Rule = (typeof RULES)[number];

interface Results {
  readonly problems: Record<Rule, string[]>;
  /** What the sequences covered, as short keys. */
  readonly covered: Set<string>;
  readonly counts: { steps: number; requests: number; writes: number; additionsApplied: number };
}

function pick<T>(random: RandomSource, items: readonly T[]): T {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('nothing to pick from');
  return item;
}

const STEP_KINDS = [
  ...Array.from({ length: 3 }, () => 'scan' as const),
  ...Array.from({ length: 2 }, () => 'setQuantity' as const),
  'ready' as const,
  ...Array.from({ length: 5 }, () => 'draft' as const),
  ...Array.from({ length: 5 }, () => 'submit' as const),
  'discardDraft' as const,
  ...Array.from({ length: 2 }, () => 'receipt' as const),
  'discuss' as const,
  ...Array.from({ length: 4 }, () => 'approve' as const),
  'scanThenApprove' as const,
  'decline' as const,
  'closeReview' as const,
  'withdraw' as const,
  ...Array.from({ length: 2 }, () => 'time' as const),
  'hangUp' as const,
  ...Array.from({ length: 4 }, () => 'deliver' as const),
  ...Array.from({ length: 2 }, () => 'replay' as const),
];
type StepKind = (typeof STEP_KINDS)[number];

/** The items an addition asks for: mostly the one that is not in the sample, and one not sold. */
const ADD_SKUS = ['COF-F', 'COF-F', 'COF-F', 'COF-I', 'RIC', 'BRD', 'TEA', 'NOPE'];
const ADD_QUANTITIES = [1, 1, 1, 2, 2, 3, 0, 100];
const SCAN_SKUS = ['COF-F', 'COF-I', 'RIC', 'BRD', 'TEA'];
const SET_QUANTITIES = [0, 0, 0, 1, 2, 3];
const PAUSES_MS = [1_000, 2_000, 10_000, 45_000, 120_000];

function text(value: unknown): string {
  return JSON.stringify(value);
}

function kindOf(entry: RequestEntry): string {
  const { request } = entry;
  if (request.kind !== 'topic') return request.kind;
  return isLineBoundEntry(entry) ? 'lineTopic' : 'plainTopic';
}

/** How many active lines of each item the basket shows. */
function activeCounts(basket: Basket): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of basket.lines) {
    if (line.quantity === 0) continue;
    const key = `${line.sku}/${line.variant}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** True when the basket shows what the request asks for, by the rule of its kind. */
function shows(entry: RequestEntry, basket: Basket): boolean {
  if (isAddItemEntry(entry)) {
    const { sku, variant, quantity, sentAtRevision } = entry.request;
    const active = basket.lines.filter(
      (line) => line.sku === sku && line.variant === variant && line.quantity > 0,
    );
    return (
      basket.revision > sentAtRevision && active.length === 1 && active[0]?.quantity === quantity
    );
  }
  if (isLineRequestEntry(entry)) {
    const line = findLine(basket, entry.request.lineId);
    return (
      line !== null &&
      line.version > entry.request.expected.lineVersion &&
      meetsRequest(entry, {
        revision: basket.revision,
        lineVersion: line.version,
        quantity: line.quantity,
        discountPaise: line.discountPaise,
      })
    );
  }
  return false;
}

/** One checkout: a register, an executor with its ledger, and the request book of the basket. */
class World {
  readonly s: Scene;
  readonly register: MemoryRegister;
  readonly executor: CommandExecutor;
  readonly driver: Driver;
  /** Commands the book emitted that have not been sent to the register yet. */
  readonly pending: RegisterCommand[] = [];
  /** Every command the book emitted. */
  readonly emitted: RegisterCommand[] = [];
  /** Every command sent through the executor at least once, the cashier's own included. */
  readonly sent: RegisterCommand[] = [];
  /** How many AddItem commands applied, by request. */
  readonly additionsApplied = new Map<RequestId, number>();
  #submits = 0;
  readonly #results: Results;
  readonly #label: string;

  constructor(seed: number, results: Results, label: string) {
    this.#results = results;
    this.#label = label;
    this.s = scene({ seed });
    this.register = new MemoryRegister(this.s.sample(), this.s.catalog, seededContext(seed + 1));
    this.executor = createExecutor({
      port: this.register,
      queue: createSerialQueue(),
      ledger: createLedger(),
    });
    this.driver = new Driver({
      seed: seed + 100,
      scope: { basketId: this.s.basketId, generation: this.s.generation },
      onStep: (record) => this.#stepped(record),
    });
  }

  get basket(): Basket {
    return this.register.basket;
  }

  problem(rule: Rule, message: string): void {
    const list = this.#results.problems[rule];
    if (list.length < PROBLEMS_KEPT) list.push(`${this.#label}: ${message}`);
  }

  cover(key: string): void {
    this.#results.covered.add(key);
  }

  /** The item as the register shows it now: its active line or null, and the basket revision. */
  itemNow(sku: string): ItemNow {
    return { activeLine: activeLineFor(this.basket, sku), revision: this.basket.revision };
  }

  factsOf(line: Line): CardFacts {
    const item = this.s.catalog.item(line.sku, line.variant);
    const offer = this.s.catalog.offerFor(line.sku, line.variant);
    return {
      itemName: item?.name ?? line.sku,
      offerDiscountPaise: offer !== null && line.discountPaise === 0 ? offer.discountPaise : null,
    };
  }

  /*
   * The steps
   */

  async step(kind: StepKind, random: RandomSource): Promise<void> {
    this.#results.counts.steps += 1;
    switch (kind) {
      case 'scan':
        await this.#cashier(this.s.scan(pick(random, SCAN_SKUS)));
        break;
      case 'setQuantity': {
        const active = this.basket.lines.filter((line) => line.quantity > 0);
        if (active.length > 0) {
          await this.#cashier(
            this.s.setQuantity(pick(random, active), pick(random, SET_QUANTITIES)),
          );
        }
        break;
      }
      case 'ready': {
        const result = markReady(this.basket);
        if (result.ok) this.register.basket = result.value.basket;
        break;
      }
      case 'scanThenApprove': {
        // The cashier scans the item of the open request and approves at once: the approval is
        // decided before the scan has been reconciled.
        const open = this.driver.book.open;
        const sku = open === null ? null : this.#skuOf(open);
        if (sku !== null) await this.#cashier(this.s.scan(sku));
        this.#book('approve', random);
        break;
      }
      case 'deliver':
        await this.#deliver();
        break;
      case 'replay':
        await this.#replay(random);
        break;
      default:
        this.#book(kind, random);
    }
    this.reconcileOpen();
    this.#checkBasket(kind);
  }

  /** Sends every command still waiting, then reconciles: what the server would reach in the end. */
  async finish(): Promise<void> {
    while (this.pending.length > 0) {
      await this.#deliver();
      this.reconcileOpen();
    }
    this.#checkBasket('finish');
    for (const command of this.emitted) {
      if (this.register.writesFor(command.commandId) !== 1) {
        this.problem('replayChangesNothing', `${command.type} was written more than once`);
      }
    }
    this.#results.counts.requests += this.#submits;
    this.#results.counts.writes += this.register.writes.length;
    this.#results.counts.additionsApplied += this.additionsApplied.size;
  }

  /** The item a request is about: the one to add, or the one of its bound line; null for none. */
  #skuOf(entry: RequestEntry): string | null {
    if (isAddItemEntry(entry)) return entry.request.sku;
    return isLineBoundEntry(entry) ? entry.line.sku : null;
  }

  /** The cashier's own write, sent at once. */
  async #cashier(command: RegisterCommand): Promise<void> {
    this.sent.push(command);
    await this.executor.execute(command);
  }

  /** Sends the oldest waiting command of the book to the register. */
  async #deliver(): Promise<void> {
    const command = this.pending.shift();
    if (command === undefined) return;
    const before = this.basket;
    const hadLine =
      command.type === 'AddItem' && activeLineFor(before, command.sku, command.variant) !== null;
    const hadTombstone =
      command.type === 'AddItem' &&
      before.lines.some((line) => line.sku === command.sku && line.quantity === 0);
    this.sent.push(command);
    const record = await this.executor.execute(command);
    this.cover(`write ${command.type} ${this.#outcome(record)}`);
    if (command.type !== 'AddItem') return;

    if (record.outcome === 'applied') {
      const applied = (this.additionsApplied.get(command.requestId) ?? 0) + 1;
      this.additionsApplied.set(command.requestId, applied);
      if (applied > 1) this.problem('addedOnce', 'two AddItem commands of one request applied');
      if (hadLine) {
        this.problem('addedOnlyWhenAbsent', 'an AddItem applied while the item had an active line');
      }
      const created = activeLineFor(this.basket, command.sku, command.variant);
      const item = this.s.catalog.item(command.sku, command.variant);
      if (
        created?.quantity !== command.absoluteQuantity ||
        created.version !== 1 ||
        created.discountPaise !== 0 ||
        created.unitPricePaise !== item?.unitPricePaise ||
        before.lines.some((line) => line.lineId === created.lineId) ||
        this.basket.lines.length !== before.lines.length + 1 ||
        this.basket.state !== 'SCANNING'
      ) {
        this.problem('addedOnlyWhenAbsent', 'an applied AddItem did not create the line asked for');
      }
      if (hadTombstone) this.cover('AddItem applied beside a removed line of the item');
      if (before.state === 'READY') this.cover('AddItem applied to a READY basket');
    } else if (hadLine) {
      if (record.outcome !== 'rejected' || record.rejection !== 'itemOnBill') {
        this.problem('addedOnlyWhenAbsent', `with a line on the bill: ${text(record)}`);
      }
      if (this.basket !== before) {
        this.problem('addedOnlyWhenAbsent', 'a refused AddItem changed the basket');
      }
    }
  }

  #outcome(record: LedgerRecord): string {
    return record.outcome === 'rejected' ? `rejected ${record.rejection}` : record.outcome;
  }

  /** Sends a command again that the executor has already recorded. */
  async #replay(random: RandomSource): Promise<void> {
    if (this.sent.length === 0) return;
    // An approved command is the likelier repeat; the cashier's own writes are repeated too.
    const fromBook = this.sent.filter((command) => command.requestId !== null);
    const command = pick(
      random,
      fromBook.length > 0 && random.nextInt(3) > 0 ? fromBook : this.sent,
    );
    const first = this.executor.recorded(command.commandId);
    const before = this.basket;
    const writes = this.register.writes.length;
    const again = await this.executor.execute({ ...command });
    if (again !== first || this.basket !== before || this.register.writes.length !== writes) {
      this.problem('replayChangesNothing', `a repeat of ${command.type} changed something`);
    }
    this.cover(`replay ${command.type} ${first === null ? 'unrecorded' : this.#outcome(first)}`);
  }

  /** One action on the request book. None of them may change the basket or reach the register. */
  #book(kind: StepKind, random: RandomSource): void {
    const before = this.basket;
    const writes = this.register.writes.length;
    const open = this.driver.book.open;
    const emitted = this.emitted.length;

    if (kind === 'time') {
      this.driver.advance(pick(random, PAUSES_MS));
    } else {
      const action = this.#action(kind, random);
      if (action !== null) {
        const step = this.driver.run(action);
        const subject = open ?? this.driver.book.open;
        const about = action.type === 'draft' || subject === null ? 'book' : kindOf(subject);
        const outcome = step.outcome === 'rejected' ? `refused ${step.reason}` : step.outcome;
        this.cover(`${action.type} ${this.#target(action)} ${about}: ${outcome}`);
      }
    }

    if (this.basket !== before || this.register.writes.length !== writes) {
      this.problem('bookWritesNothing', `${kind} changed the basket or wrote to the register`);
    }
    if (open?.request.kind === 'topic' && this.emitted.length !== emitted) {
      this.problem('topicWritesNothing', `${kind} on a topic emitted a command`);
    }
  }

  /** What an action names on the bill: a line, an item or nothing. */
  #target(action: RequestAction): string {
    if ('line' in action) return 'line';
    if ('item' in action) return 'item';
    return 'none';
  }

  #action(kind: StepKind, random: RandomSource): RequestAction | null {
    const basketState = this.basket.state;
    const { book } = this.driver;
    switch (kind) {
      case 'draft':
        return this.#draft(random);
      case 'submit': {
        const entry = book.draft;
        if (entry === null) return { type: 'submit', draftId: UNKNOWN_DRAFT_ID, basketState };
        const { draftId } = entry.draft;
        if (isLineBoundDraftEntry(entry)) {
          const line = findLine(this.basket, entry.draft.lineId);
          return line === null ? null : { type: 'submit', draftId, line, basketState };
        }
        if (isAddItemDraftEntry(entry)) {
          return { type: 'submit', draftId, item: this.itemNow(entry.draft.sku), basketState };
        }
        return { type: 'submit', draftId, basketState };
      }
      case 'discardDraft':
        return book.draft === null
          ? null
          : { type: 'discardDraft', draftId: book.draft.draft.draftId, reason: 'cancelled' };
      case 'hangUp':
        return { type: 'terminate', reason: 'callEnded' };
      default:
        break;
    }

    const entry = book.open;
    if (entry === null) return null;
    const { requestId, version } = entry.request;
    // Now and then the cashier acts on the version before this one.
    const expectedVersion = random.nextInt(12) === 0 ? version - 1 : version;
    switch (kind) {
      case 'receipt':
        return { type: 'receipt', requestId };
      case 'discuss':
      case 'decline':
      case 'closeReview':
      case 'withdraw':
        return { type: kind, requestId, expectedVersion };
      case 'approve': {
        if (isLineBoundEntry(entry)) {
          const line = findLine(this.basket, entry.request.lineId);
          return line === null ? null : { type: 'approve', requestId, expectedVersion, line };
        }
        if (isAddItemEntry(entry)) {
          const item = this.itemNow(entry.request.sku);
          return { type: 'approve', requestId, expectedVersion, item };
        }
        return { type: 'approve', requestId, expectedVersion };
      }
      default:
        return null;
    }
  }

  #draft(random: RandomSource): RequestAction {
    const basketState = this.basket.state;
    const roll = random.nextInt(10);
    if (roll < 5) {
      // Two times in three an item that has no active line now, when there is one.
      const absent = this.s.catalog.items
        .map((item) => item.sku)
        .filter((each) => activeLineFor(this.basket, each) === null);
      const sku =
        absent.length > 0 && random.nextInt(3) > 0 ? pick(random, absent) : pick(random, ADD_SKUS);
      const item = this.s.catalog.item(sku);
      return {
        type: 'draft',
        item: this.itemNow(sku),
        proposal: {
          kind: 'addItem',
          sku,
          variant: STANDARD_VARIANT,
          quantity: pick(random, ADD_QUANTITIES),
        },
        facts:
          item === null
            ? null
            : { itemName: item.name, size: item.size, unitPricePaise: item.unitPricePaise },
        basketState,
      };
    }
    if (roll < 7) {
      return {
        type: 'draft',
        proposal: { kind: 'topic', topic: pick(random, REQUEST_TOPICS) },
        basketState,
      };
    }
    // Any line of the bill, removed ones included.
    const line = pick(random, this.basket.lines);
    const facts = this.factsOf(line);
    if (roll < 8) {
      return {
        type: 'draft',
        line,
        proposal: { kind: 'topic', topic: pick(random, LINE_TOPICS) },
        facts,
        basketState,
      };
    }
    const proposal = pick(random, [
      { kind: 'setQuantity', quantity: pick(random, SET_QUANTITIES) },
      { kind: 'remove' },
      { kind: 'priceReview' },
      { kind: 'discountReview' },
    ] as const);
    return { type: 'draft', line, proposal, facts, basketState };
  }

  /*
   * Reconciliation, as the server runs it after every committed change
   */

  reconcileOpen(): void {
    const entry = this.driver.book.open;
    if (entry === null) return;
    const { request } = entry;
    const verdict = reconcile({
      entry,
      snapshot: this.basket,
      command: request.commandId === null ? null : this.executor.recorded(request.commandId),
      sourceHealth: 'live',
    });
    const detail =
      verdict.verdict === 'pending'
        ? verdict.reason
        : verdict.verdict === 'verified'
          ? verdict.origin
          : '';
    this.cover(`verdict ${kindOf(entry)} ${request.status}: ${verdict.verdict} ${detail}`.trim());
    if (verdict.verdict === 'pending') {
      if (request.kind === 'topic' && verdict.reason !== 'nothingToSettle') {
        this.problem('topicWritesNothing', `a topic was pending as ${verdict.reason}`);
      }
      return;
    }
    if (request.kind === 'topic') {
      this.problem('topicWritesNothing', `reconcile settled a topic as ${verdict.verdict}`);
    }
    const emitted = this.emitted.length;
    const step = this.driver.run({
      type: 'settle',
      requestId: request.requestId,
      settlement: verdict,
    });
    if (step.outcome !== 'applied' || this.emitted.length !== emitted) {
      this.problem(
        'settle',
        `${kindOf(entry)} ${request.status}: ${text(verdict)} was not applied`,
      );
    }
  }

  /*
   * Checks
   */

  #checkBasket(kind: string): void {
    for (const [item, count] of activeCounts(this.basket)) {
      if (count > 1) this.problem('oneActiveLine', `${item} has ${String(count)} active lines`);
    }
    const { book } = this.driver;
    if ((book.open === null ? 0 : 1) + book.closed.length !== this.#submits) {
      this.problem('draftEmitsNothing', `after ${kind} the book holds a request nobody sent`);
    }
  }

  /** Every step of the book, deadlines included. */
  #stepped(record: StepRecord): void {
    const { action, step, before } = record;
    const effects = effectsOf(step);
    const commands = commandsOf(effects);
    const after = step.state;

    if (step.outcome === 'rejected' && !REQUEST_REFUSALS.includes(step.reason)) {
      this.problem('refusals', `${action.type} was refused as ${String(step.reason)}`);
    }
    if (action.type === 'submit' && step.outcome === 'applied') this.#submits += 1;

    // Records: what changed in this step passes the contracts schemas.
    const changed = after.open ?? after.closed.at(-1) ?? null;
    const problems = [
      ...(after.draft === null || DraftSchema.safeParse(after.draft.draft).success
        ? []
        : ['the draft']),
      ...entryProblems([changed]),
      ...effectProblems(effects, record.at),
    ];
    for (const found of problems) this.problem('records', `${action.type}: ${found}`);

    // A draft, its discard and its expiry emit nothing but timers.
    const ofDraft =
      action.type === 'draft' ||
      action.type === 'discardDraft' ||
      (action.type === 'deadline' && action.timer.kind === 'draft');
    if (ofDraft && effects.some((e) => e.type !== 'startTimer' && e.type !== 'cancelTimer')) {
      this.problem('draftEmitsNothing', `${action.type} emitted more than a timer`);
    }
    if (ofDraft && (after.open !== before.open || after.closed !== before.closed)) {
      this.problem('draftEmitsNothing', `${action.type} changed a request`);
    }

    // Commands: only an approval emits one, exactly one, bound to the request it approves.
    for (const command of commands) {
      this.emitted.push(command);
      this.pending.push(command);
    }
    if (commands.length > 0) {
      const approvedEntry = before.open;
      const [command] = commands;
      if (
        action.type !== 'approve' ||
        commands.length !== 1 ||
        command === undefined ||
        approvedEntry === null ||
        command.requestId !== approvedEntry.request.requestId ||
        command.requestId !== action.requestId
      ) {
        this.problem('approvalOnly', `${action.type} emitted ${String(commands.length)} commands`);
      } else {
        this.#checkEmitted(command, approvedEntry);
      }
    }

    // A topic is only ever open, done, declined, withdrawn or expired.
    if (changed !== null && changed.request.kind === 'topic') {
      const { status, commandId, observed, origin } = changed.request;
      if (
        !isTopicRequestStatus(status) ||
        commandId !== null ||
        observed !== null ||
        origin !== null
      ) {
        this.problem('topicWritesNothing', `a topic became ${status}`);
      }
    }

    // VERIFIED: only by a settlement, and only while the basket shows the matching line.
    const previous = before.open;
    const closedNow = after.closed.at(-1) ?? null;
    if (
      previous !== null &&
      closedNow !== null &&
      closedNow.request.requestId === previous.request.requestId &&
      after.open === null
    ) {
      const status: RequestStatus = closedNow.request.status;
      this.cover(`closed ${kindOf(closedNow)} ${status} ${closedNow.request.origin ?? ''}`.trim());
      if (status === 'VERIFIED') {
        if (action.type !== 'settle') {
          this.problem('verifiedBySnapshot', `${action.type} verified a request`);
        }
        if (!shows(closedNow, this.basket)) {
          this.problem(
            'verifiedBySnapshot',
            `${kindOf(closedNow)} was VERIFIED while the basket does not show it`,
          );
        }
        const { observed } = closedNow.request;
        if (observed?.revision !== this.basket.revision) {
          this.problem('verifiedBySnapshot', 'the evidence is not of the current basket');
        }
      }
    }
  }

  /** The command an approval emitted is the write of the request it approves, and its only one. */
  #checkEmitted(command: RegisterCommand, entry: RequestEntry): void {
    const { request } = entry;
    const earlier = this.emitted.filter((each) => each.requestId === request.requestId);
    if (earlier.length !== 1) {
      this.problem('addedOnce', `${String(earlier.length)} commands were emitted for one request`);
    }
    if (request.kind === 'topic') {
      this.problem('topicWritesNothing', `a topic emitted ${command.type}`);
      return;
    }
    if (isAddItemEntry(entry)) {
      const { sku, variant, quantity } = entry.request;
      if (
        command.type !== 'AddItem' ||
        command.sku !== sku ||
        command.variant !== variant ||
        command.absoluteQuantity !== quantity ||
        Object.hasOwn(command, 'unitPricePaise')
      ) {
        this.problem('approvalOnly', `an addition emitted ${text(command)}`);
      }
      return;
    }
    if (command.type === 'AddItem') {
      this.problem('approvalOnly', `a ${request.kind} request emitted AddItem`);
    }
  }
}

/**
 * The next step: any of them, in any order. One time in two the step the checkout is waiting for
 * comes first (a draft, its submit, the write of an approved command), so that requests are made
 * and carried out often enough; the other half keeps every other order in play.
 */
function nextKind(world: World, random: RandomSource): StepKind {
  const kind = pick(random, STEP_KINDS);
  if (random.nextInt(2) === 0) return kind;
  const { draft, open } = world.driver.book;
  if (open === null) return draft === null ? 'draft' : 'submit';
  return world.pending.length > 0 ? 'deliver' : kind;
}

async function run(): Promise<Results> {
  const results: Results = {
    problems: Object.fromEntries(RULES.map((rule) => [rule, [] as string[]])) as Record<
      Rule,
      string[]
    >,
    covered: new Set<string>(),
    counts: { steps: 0, requests: 0, writes: 0, additionsApplied: 0 },
  };
  const random = createSeededRandom(SEED);
  for (let sequence = 0; sequence < SEQUENCES; sequence += 1) {
    const world = new World(sequence + 1, results, `sequence ${String(sequence)}`);
    for (let index = 0; index < STEPS; index += 1) {
      await world.step(nextKind(world, random), random);
    }
    await world.finish();
  }
  return results;
}

/** Command IDs are unique across the commands a checkout sent. */
function uniqueIds(commands: readonly RegisterCommand[]): boolean {
  const ids = new Set<CommandId>(commands.map((command) => command.commandId));
  return ids.size === commands.length;
}

describe('random checkouts with additions, topics and requests bound to a line', () => {
  // The sequences run once, inside the first test that asks for them: the in-memory register
  // checks every event it publishes with a soft assertion, which needs a running test.
  let memo: Promise<Results> | null = null;
  const all = (): Promise<Results> => (memo ??= run());
  const problemsOf = async (rule: Rule): Promise<string[]> => (await all()).problems[rule];

  it('[T09] the sequences are long enough to mean something, and the same on every run', async () => {
    const results = await all();
    expect(results.counts.steps).toBe(SEQUENCES * STEPS);
    expect(results.counts.requests).toBeGreaterThan(SEQUENCES * 10);
    expect(results.counts.writes).toBeGreaterThan(SEQUENCES * 15);
    expect(results.counts.additionsApplied).toBeGreaterThan(SEQUENCES);

    const first = new World(1, { ...results, covered: new Set(), problems: results.problems }, 'a');
    const second = new World(
      1,
      { ...results, covered: new Set(), problems: results.problems },
      'b',
    );
    const randomA = createSeededRandom(7);
    const randomB = createSeededRandom(7);
    for (let index = 0; index < 40; index += 1) {
      await first.step(pick(randomA, STEP_KINDS), randomA);
      await second.step(pick(randomB, STEP_KINDS), randomB);
    }
    expect(text(first.basket)).toBe(text(second.basket));
    expect(text(first.driver.book)).toBe(text(second.driver.book));
    expect(uniqueIds(first.sent)).toBe(true);
  });

  it('[T09] no item ever has two active lines', async () => {
    expect(await problemsOf('oneActiveLine')).toEqual([]);
  });

  it('[T09] an addition is carried out at most once: one AddItem per request is emitted and at most one applies', async () => {
    expect(await problemsOf('addedOnce')).toEqual([]);
  });

  it('[T09] an AddItem applies only when the item has no active line, and is otherwise refused as itemOnBill with the basket unchanged', async () => {
    expect(await problemsOf('addedOnlyWhenAbsent')).toEqual([]);
  });

  it('[F07] a topic never emits a command and is never approved, verified, stale or failed', async () => {
    expect(await problemsOf('topicWritesNothing')).toEqual([]);
  });

  it('[F07] no action on the request book changes the basket or reaches the register', async () => {
    expect(await problemsOf('bookWritesNothing')).toEqual([]);
  });

  it('[F07] a command is emitted only by an approval, one per approval, as the write of the approved request', async () => {
    expect(await problemsOf('approvalOnly')).toEqual([]);
  });

  it('[T08] a request of any kind ends VERIFIED only by a settlement, while the basket shows the matching line', async () => {
    expect(await problemsOf('verifiedBySnapshot')).toEqual([]);
  });

  it('[F07] nothing is emitted for a draft that was not submitted, and only a submit makes a request', async () => {
    expect(await problemsOf('draftEmitsNothing')).toEqual([]);
  });

  it('[T09] a repeated command ID returns the first result, is never written again and changes nothing', async () => {
    expect(await problemsOf('replayChangesNothing')).toEqual([]);
  });

  it('[T08] every settlement reconcile returns is applied by the reducer, and emits no command', async () => {
    expect(await problemsOf('settle')).toEqual([]);
  });

  it('[F07] every draft, request, card and event of every step passes the contracts schemas', async () => {
    expect(await problemsOf('records')).toEqual([]);
    expect(await problemsOf('refusals')).toEqual([]);
  });

  it('[T09] the sequences reach the cases the rules are about', async () => {
    const expected = [
      // An addition refused as a draft, at the submit and at the approval.
      'draft item book: refused itemOnBill',
      'draft item book: refused unknownItem',
      'draft item book: refused quantityOutOfRange',
      'draft item book: applied',
      'submit item book: refused targetChanged',
      'submit item addItem: applied',
      'approve item addItem: refused lineChanged',
      'approve item addItem: applied',
      'closeReview none addItem: refused notAllowed',
      // The write of an addition.
      'write AddItem applied',
      'write AddItem rejected itemOnBill',
      'AddItem applied beside a removed line of the item',
      'AddItem applied to a READY basket',
      'replay AddItem applied',
      'replay AddItem rejected itemOnBill',
      // How an addition ends.
      'closed addItem VERIFIED COMMAND',
      'closed addItem VERIFIED MANUAL',
      'closed addItem STALE',
      'closed addItem DECLINED',
      'closed addItem WITHDRAWN',
      'closed addItem EXPIRED',
      'verdict addItem QUEUED: pending unchanged',
      'verdict addItem APPROVED_PENDING: pending awaitingResult',
      'verdict addItem APPROVED_PENDING: stale',
      'verdict addItem UNCERTAIN: pending awaitingResult',
      // Topics.
      'submit none plainTopic: applied',
      'submit line lineTopic: applied',
      'approve none plainTopic: refused notAllowed',
      'approve line lineTopic: refused notAllowed',
      'closed plainTopic REVIEWED_NO_CHANGE',
      'closed lineTopic REVIEWED_NO_CHANGE',
      'closed plainTopic DECLINED',
      'closed plainTopic WITHDRAWN',
      'closed plainTopic EXPIRED',
      'closed lineTopic EXPIRED',
      'verdict plainTopic QUEUED: pending nothingToSettle',
      'verdict lineTopic DISCUSS: pending nothingToSettle',
      // The kinds bound to a line still run beside them.
      'closed setQuantity VERIFIED COMMAND',
      'closed remove VERIFIED MANUAL',
      'closed priceReview REVIEWED_NO_CHANGE',
      'write SetQuantity applied',
    ];
    const results = await all();
    const missing = expected.filter((key) => !results.covered.has(key));
    expect(
      missing,
      [...results.covered]
        .filter((key) => !key.startsWith('verdict'))
        .sort()
        .join('\n'),
    ).toEqual([]);
    // No fault is injected here: every write has a definite result.
    expect([...results.covered].filter((key) => key.endsWith(' unknown'))).toEqual([]);
    // No topic was ever settled by reconcile or closed in a status a topic cannot have.
    const topicKeys = [...results.covered].filter((key) => key.includes('Topic'));
    for (const forbidden of ['VERIFIED', 'STALE', 'FAILED', 'APPROVED_PENDING', 'UNCERTAIN']) {
      expect(topicKeys.filter((key) => key.includes(forbidden))).toEqual([]);
    }
  });
});
