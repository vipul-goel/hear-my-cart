/*
 * Random orders of everything that can happen around an addition or a topic: scans, edits, drafts,
 * answers, receipts, clicks, withdrawals, silence, hang-ups, slow, lost and refused writes, and
 * commands that arrive again. Whatever the order, an item is never added twice, a topic never
 * writes, nothing is VERIFIED that the bill does not show, and nothing leaves a draft that was not
 * sent. The orders are seeded, so a failure names the seed that repeats it.
 */
import { isAddition, isTopic, type RequestId } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { RegisterCommand } from '../../../src/commands/api.js';
import { createSeededRandom, type RandomSource } from '../../../src/kernel/index.js';
import type { Fault } from '../../../src/testing/index.js';
import {
  Checkout,
  EVERY_TOPIC,
  FILTER_COFFEE,
  TEA,
  activeLines,
  addition,
  cardsIn,
  commandsIn,
  effectsOf,
  must,
  publishedIn,
  type Ask,
  type RequestStep,
} from './checkout-harness.js';

const ORDERS = 400;
const STEPS = 45;

const FAULTS: readonly Fault[] = [
  { kind: 'none' },
  { kind: 'none' },
  { kind: 'delay', delayMs: 3_000 },
  { kind: 'delay', delayMs: 12_000 },
  { kind: 'appliedUnconfirmed' },
  { kind: 'reject', rejection: 'amountUnsafe' },
];

function pick<T>(random: RandomSource, from: readonly T[]): T {
  return must(from[random.nextInt(from.length)], 'something to pick');
}

/** One checkout driven by chance, with what it did. */
class RandomOrder {
  readonly c: Checkout;
  readonly random: RandomSource;
  /** What happened, for the message of a failure. */
  readonly did: string[] = [];
  /** The requests whose draft was sent. */
  readonly sent = new Set<RequestId>();
  /** Every command that was made, by the cashier or by an approval. */
  readonly commands: RegisterCommand[] = [];
  /** Approved commands that are still on their way to the register. */
  readonly #held: RegisterCommand[] = [];
  /** How often each request had been spoken of when its call ended. */
  readonly #heardAtHangUp = new Map<RequestId, number>();
  #clicks = 0;
  #answered = 0;

  constructor(seed: number) {
    this.c = new Checkout({ seed });
    this.random = createSeededRandom(seed * 7_919 + 1);
  }

  /** A click or a withdrawal is a task of the same serial queue as the writes. */
  #queued(name: string, act: () => RequestStep): void {
    this.#clicks += 1;
    void this.c.queue
      .run(this.c.scope, () => {
        this.did.push(`${name}: ${act().outcome}`);
      })
      .finally(() => {
        this.#answered += 1;
      });
  }

  #ask(): Ask {
    return this.random.nextInt(3) === 0
      ? pick(
          this.random,
          EVERY_TOPIC.filter((ask) => ask.kind === 'topic' || this.#hasTea()),
        )
      : addition(1 + this.random.nextInt(2));
  }

  #hasTea(): boolean {
    return this.c.activeLines(TEA).length > 0;
  }

  #cashier(command: RegisterCommand): void {
    this.commands.push(command);
    this.c.perform(command);
  }

  /** A request of this checkout, the open one more often than an old one. */
  #target(): RequestId | null {
    const { open, closed } = this.c.book;
    if (open !== null && this.random.nextInt(8) > 0) return open.request.requestId;
    return closed.length === 0 ? null : pick(this.random, closed).request.requestId;
  }

  async step(): Promise<void> {
    const { c, random } = this;
    const draw = random.nextInt(100);
    const id = this.#target();
    if (draw < 9) {
      this.did.push('scan filter coffee');
      this.#cashier(c.bench.scan(FILTER_COFFEE));
    } else if (draw < 13) {
      this.did.push('scan tea');
      this.#cashier(c.bench.scan(TEA));
    } else if (draw < 20) {
      const line = c.activeLines(pick(random, [FILTER_COFFEE, FILTER_COFFEE, TEA]))[0];
      const quantity = random.nextInt(3);
      if (line !== undefined) {
        this.did.push(`set ${line.sku} to ${String(quantity)}`);
        this.#cashier(c.bench.setQuantity(line, quantity));
      }
    } else if (draw < 36) {
      const ask = this.#ask();
      const step = c.draft(ask);
      this.did.push(`draft ${ask.name}: ${step.outcome}`);
      this.#nothingLeft(step);
    } else if (draw < 54) {
      if (c.book.draft !== null) {
        const step = c.submit();
        this.did.push(`submit: ${step.outcome}`);
        if (step.outcome === 'applied') {
          this.sent.add(must(c.book.open, 'the sent request').request.requestId);
        } else {
          this.#nothingLeft(step);
        }
      }
    } else if (draw < 60) {
      if (id !== null) this.did.push(`receipt: ${c.receipt(id).outcome}`);
    } else if (draw < 63) {
      if (id !== null) this.#queued('discuss', () => c.discuss(id));
    } else if (draw < 76) {
      if (id !== null) this.#click(id);
    } else if (draw < 79) {
      if (id !== null) this.#queued('withdraw', () => c.withdraw(id));
    } else if (draw < 81) {
      if (id !== null) this.#queued('decline', () => c.decline(id));
    } else if (draw < 83) {
      if (id !== null) this.#queued('done', () => c.done(id));
    } else if (draw < 86) {
      const ms = pick(random, [500, 2_500, 11_000, 50_000, 125_000]);
      this.did.push(`wait ${String(ms)}`);
      await c.advanceBy(ms);
    } else if (draw < 88) {
      this.#hangUp();
    } else if (draw < 92) {
      const fault = pick(random, FAULTS);
      this.did.push(`the register: ${fault.kind}`);
      c.setFault(fault);
    } else {
      this.#replay();
    }
    if (this.#held.length > 0 && random.nextInt(2) === 0) this.#release();
    if (random.nextInt(4) > 0) await c.settle();
  }

  /** The approve button, pressed once or twice, with its command sent at once or on its way. */
  #click(id: RequestId): void {
    const { c } = this;
    const { version } = c.request(id);
    const held = this.random.nextInt(2) === 0;
    for (let press = this.random.nextInt(3) === 0 ? 0 : 1; press < 2; press += 1) {
      this.#queued('approve', () => {
        const before = c.emitted.length;
        const step = held ? c.approveHeld(id, version) : c.approve(id, version);
        const made = c.emitted.slice(before);
        this.commands.push(...made);
        if (held) this.#held.push(...made);
        return step;
      });
    }
  }

  #release(): void {
    const command = this.#held.shift();
    if (command === undefined) return;
    this.did.push('the approved command reaches the register');
    this.c.perform(command);
  }

  #hangUp(): void {
    const { c } = this;
    const known = new Set(c.book.callEnded);
    this.did.push(`hang up: ${c.terminate('callEnded').outcome}`);
    for (const id of c.book.callEnded) {
      if (!known.has(id)) this.#heardAtHangUp.set(id, c.heard(id).length);
    }
  }

  /** A command that was sent before arrives again, with the same ID. */
  #replay(): void {
    const again = this.commands.filter((command) => this.c.wasSent(command));
    if (again.length === 0) return;
    const command = pick(this.random, again);
    this.did.push(`replay ${command.type}`);
    void this.c.executor.execute(command);
  }

  #nothingLeft(step: RequestStep): void {
    const effects = effectsOf(step);
    expect(cardsIn(effects), 'cards of a draft that was not sent').toEqual([]);
    expect(commandsIn(effects), 'commands of a draft that was not sent').toEqual([]);
    expect(publishedIn(effects), 'events of a draft that was not sent').toEqual([]);
  }

  /** What holds after every step, in whatever order. */
  check(): void {
    const { c } = this;
    for (const sku of [FILTER_COFFEE, TEA]) {
      expect(c.activeLines(sku).length, `active lines of ${sku}`).toBeLessThanOrEqual(1);
    }
    const { open, closed } = c.book;
    const requests = [...closed, ...(open === null ? [] : [open])].map(({ request }) => request);
    expect(new Set(requests.map(({ requestId }) => requestId))).toEqual(this.sent);

    const byCommand = new Map(c.emitted.map((command) => [command.commandId, command]));
    const added = c.appliedAdditions().map((id) => byCommand.get(id)?.requestId);
    expect(new Set(added).size, 'applied additions, one at most for a request').toBe(added.length);
    for (const command of c.emitted) {
      const { requestId } = command;
      const request = requests.find((each) => each.requestId === requestId);
      expect(command.type, 'the only command of these requests').toBe('AddItem');
      expect(request?.kind, 'the request of a command').toBe('addItem');
      expect(c.faulty.writesFor(command.commandId)).toBeLessThanOrEqual(1);
    }
    expect(new Set(c.emitted.map(({ requestId }) => requestId)).size).toBe(c.emitted.length);

    for (const request of requests) {
      if (request.status !== 'VERIFIED') continue;
      if (!isAddition(request)) throw new Error('only an addition can be VERIFIED here');
      const proof = c.verdicts.filter(
        ({ requestId, verdict }) =>
          requestId === request.requestId && verdict.verdict === 'verified',
      );
      expect(proof, 'verified once').toHaveLength(1);
      const { snapshot } = must(proof[0], 'the verdict');
      expect(activeLines(snapshot, request.sku).map(({ quantity }) => quantity)).toEqual([
        request.quantity,
      ]);
      expect(snapshot.revision).toBeGreaterThan(request.sentAtRevision);
    }
    for (const [id, heard] of this.#heardAtHangUp) {
      expect(c.heard(id).length, 'said about a request whose call ended').toBe(heard);
    }
  }

  /** Lets everything on its way arrive, so that every write and every click has an answer. */
  async finish(): Promise<void> {
    while (this.#held.length > 0) this.#release();
    await this.c.advanceBy(2_000_000);
    expect(this.#answered, 'every click was answered').toBe(this.#clicks);
  }
}

describe('[T09] additions and topics in random orders', () => {
  test(
    '[T09] in no order is an item added twice, a topic written, a request VERIFIED without its line, or anything sent from a draft',
    { timeout: 60_000 },
    async () => {
      const seen = new Map<string, number>();
      const count = (what: string): void => {
        seen.set(what, (seen.get(what) ?? 0) + 1);
      };

      for (let seed = 1; seed <= ORDERS; seed += 1) {
        const order = new RandomOrder(seed);
        try {
          for (let step = 0; step < STEPS; step += 1) {
            await order.step();
            order.check();
          }
          await order.finish();
          order.check();
        } catch (error: unknown) {
          throw new Error(`Seed ${String(seed)}, after:\n${order.did.join('\n')}`, {
            cause: error,
          });
        }
        const { c } = order;
        for (const { request } of c.book.closed) {
          count(`${request.kind} ${request.status} ${request.origin ?? ''}`.trim());
          if (isTopic(request)) expect(c.writesFor(request.requestId)).toEqual([]);
        }
        for (const line of order.did) if (line.startsWith('replay AddItem')) count('replayed');
        if (c.bench.register.writes.some((command) => command.type === 'AddItem')) count('written');
        if (c.book.callEnded.length > 0) count('hung up while approved');
      }

      // The orders did reach what they are meant to try.
      for (const what of [
        'addItem VERIFIED COMMAND',
        'addItem VERIFIED MANUAL',
        'addItem STALE',
        'addItem FAILED',
        'addItem EXPIRED',
        'addItem WITHDRAWN',
        'addItem DECLINED',
        'topic REVIEWED_NO_CHANGE',
        'topic EXPIRED',
        'topic WITHDRAWN',
        'topic DECLINED',
        'replayed',
        'written',
        'hung up while approved',
      ]) {
        expect(seen.get(what) ?? 0, what).toBeGreaterThan(0);
      }
    },
  );
});
