import {
  CallHandleSchema,
  GenerationSchema,
  RequestIdSchema,
  RequestStatusSchema,
  VersionSchema,
  type Basket,
  type CallHandle,
  type EnvSource,
  type Generation,
  type LaneLabel,
  type LineId,
  type LineTopic,
  type Request,
  type RequestCard,
  type RequestId,
  type RequestStatus,
  type RequestTopic,
  type Version,
} from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { defaultWebRoot } from '@hear-my-cart/server/app';
import { registerServicesOf } from '@hear-my-cart/server/register';
import type {
  CallerKey,
  CommitFault,
  PairingService,
  ReceiptFault,
  RegisterServices,
} from '@hear-my-cart/server/services';
import type { APIRequestContext, BrowserContext, BrowserContextOptions } from '@playwright/test';

import { expect, test as base } from '../../support/browser.js';
import { createTestApp, type TestApp } from '../../support/harness.js';
import { RegisterPage, trackPageSockets } from './register-page.js';

export * from './demo-data.js';
export * from './register-page.js';
export { expect };

/*
 * The register tests' `test`: tests/support/browser.ts's own `test`, so that its outside-request
 * guard and base URL apply, with these changes and additions.
 *
 * - `appUnderTest` (worker): the same app as browser.ts makes, built with `appEnv`. Every test of a
 *   worker opens lanes on one app, so the per-address lane limit is raised for the tests; nothing
 *   else is changed. Its clock and timers are the fake scheduler: they move only when a test calls
 *   `server.advance`.
 * - `services` (worker): the app's register services, to stand in for a caller and to read what
 *   the page alone cannot show.
 * - `openRegister` (test): a register page in a new browser context of its own, closed when the
 *   test ends, with the same outside-request guard as the default page.
 * - `server` (test): the development test seam over HTTP, the stand-in caller and the fake clock.
 */

/** The environment of the tests' app: local mode, with the per-address lane limit raised. */
export const REGISTER_TEST_ENV: EnvSource = Object.freeze({
  // One app serves every test of a worker; the default allows 10 new lanes per address in 10
  // minutes of its fake clock, fewer than a worker's tests open.
  LANES_PER_IP_PER_WINDOW: '1000',
});

/** What a test asks the request seam for: the target line, and what the shopper asks. */
export type SeamProposal =
  | { readonly kind: 'setQuantity'; readonly quantity: number }
  | { readonly kind: 'remove' }
  | { readonly kind: 'priceReview' }
  | { readonly kind: 'discountReview' };

/** The target of a seam request: the SKU of an active line, or a line ID. */
export type SeamTarget = { readonly sku: string } | { readonly lineId: LineId };

/** An item of the store that is to be added to the bill, and how many of it. */
export interface SeamAddition {
  readonly kind: 'addItem';
  readonly quantity: number;
}

/** A topic for the cashier. Only a topic of `LineTopic` may be about a line of the bill. */
export interface SeamTopic<T extends RequestTopic = RequestTopic> {
  readonly kind: 'topic';
  readonly topic: T;
}

/** What a topic alone is about: nothing on the bill. */
type SeamNoTarget = Readonly<Record<string, never>>;

/** A confirmed request the seam created, as the seam answered, with its basket generation. */
export interface CreatedRequest {
  readonly lane: LaneLabel;
  readonly requestId: RequestId;
  readonly generation: Generation;
  readonly requestVersion: Version;
  readonly status: RequestStatus;
  /** The basket generation the request belongs to, for in-process reads. */
  readonly scope: BasketScope;
}

/** The seam's answer to a request it did not create: 404 for a lane not open, 409 refused. */
export interface SeamRefusal {
  readonly status: number;
  readonly body: unknown;
}

/**
 * A caller the test stands in for: a call handle no real call has, and a rate-limit key of its
 * own, so that callers of different tests never share an attempt limit.
 */
export interface StandInCaller {
  readonly handle: CallHandle;
  readonly key: CallerKey;
}

let callerCount = 0;

/**
 * The server side of a register test: the development test seam (docs/TEST_PLAN.md) over HTTP, a
 * stand-in caller through the pairing service, in-process reads, and the fake clock.
 */
export class ServerSide {
  readonly services: RegisterServices;
  readonly #request: APIRequestContext;
  readonly #app: TestApp;

  constructor(request: APIRequestContext, services: RegisterServices, app: TestApp) {
    this.#request = request;
    this.services = services;
    this.#app = app;
  }

  /** The address of a seam route of a lane. */
  #seamUrl(lane: LaneLabel, path: string): string {
    return `${this.#app.origin}/api/dev/lanes/${encodeURIComponent(lane)}${path}`;
  }

  /*
   * The test seam
   */

  /**
   * Creates a confirmed request on the lane's current basket, as a shopper's fresh 1 would: the
   * request is QUEUED and its card goes to the lane's register. Fails unless the seam answers 201.
   */
  async createRequest(
    lane: LaneLabel,
    target: SeamTarget | SeamNoTarget,
    proposal: SeamProposal | SeamAddition | SeamTopic,
  ): Promise<CreatedRequest> {
    const response = await this.#request.post(this.#seamUrl(lane, '/requests'), {
      data: { ...target, proposal },
    });
    const body: unknown = await response.json();
    expect(response.status(), `the seam refused the request: ${JSON.stringify(body)}`).toBe(201);
    if (typeof body !== 'object' || body === null) throw new Error('The seam answered no object.');
    const fields = body as Readonly<Record<string, unknown>>;
    const generation = GenerationSchema.parse(fields.generation);
    const scope = this.scope(lane);
    expect(scope.generation, 'the request belongs to the lane basket generation').toBe(generation);
    return {
      lane,
      requestId: RequestIdSchema.parse(fields.requestId),
      generation,
      requestVersion: VersionSchema.parse(fields.requestVersion),
      status: RequestStatusSchema.parse(fields.status),
      scope,
    };
  }

  /** A confirmed request to add `quantity` of an item of the store that is not on the bill. */
  createAddition(lane: LaneLabel, sku: string, quantity: number): Promise<CreatedRequest> {
    return this.createRequest(lane, { sku }, { kind: 'addItem', quantity });
  }

  /** A confirmed topic for the cashier, about nothing on the bill. */
  createTopic(lane: LaneLabel, topic: RequestTopic): Promise<CreatedRequest> {
    return this.createRequest(lane, {}, { kind: 'topic', topic });
  }

  /** A confirmed topic for the cashier, about a line of the bill. */
  createLineTopic(lane: LaneLabel, target: SeamTarget, topic: LineTopic): Promise<CreatedRequest> {
    return this.createRequest(lane, target, { kind: 'topic', topic });
  }

  /** Asks the seam for a request that it is expected to refuse, and returns its answer. */
  async refusedRequest(
    lane: LaneLabel,
    target: SeamTarget,
    proposal: SeamProposal,
  ): Promise<SeamRefusal> {
    const response = await this.#request.post(this.#seamUrl(lane, '/requests'), {
      data: { ...target, proposal },
    });
    const body: unknown = await response.json();
    expect(response.status(), 'the seam created a request it was expected to refuse').not.toBe(201);
    return { status: response.status(), body };
  }

  /** Sets the lane's render receipt fault: `delay` holds each receipt on the fake clock. */
  async setReceiptFault(lane: LaneLabel, fault: ReceiptFault): Promise<void> {
    const response = await this.#request.put(this.#seamUrl(lane, '/faults/receipt'), {
      data: fault,
    });
    expect(response.status(), 'the seam did not set the receipt fault').toBe(204);
  }

  /** Sets the lane's register write fault. */
  async setCommitFault(lane: LaneLabel, fault: CommitFault): Promise<void> {
    const response = await this.#request.put(this.#seamUrl(lane, '/faults/commit'), {
      data: fault,
    });
    expect(response.status(), 'the seam did not set the commit fault').toBe(204);
  }

  /** Sets both of the lane's faults back to none. */
  async clearFaults(lane: LaneLabel): Promise<void> {
    const response = await this.#request.delete(this.#seamUrl(lane, '/faults'));
    expect(response.status(), 'the seam did not clear the faults').toBe(204);
  }

  /*
   * In-process reads
   */

  /** The lane's current basket. Fails for a lane that is not open. */
  basket(lane: LaneLabel): Basket {
    const current = this.services.store.current(lane);
    if (current === null) throw new Error('The lane is not open.');
    return current.basket;
  }

  /** Whether the lane is open. */
  hasLane(lane: LaneLabel): boolean {
    return this.services.store.hasLane(lane);
  }

  /** The lane's current basket generation. */
  scope(lane: LaneLabel): BasketScope {
    const basket = this.basket(lane);
    return { basketId: basket.id, generation: basket.generation };
  }

  /** A request as the server holds it now. Fails when the server holds no such request. */
  request(created: Pick<CreatedRequest, 'scope' | 'requestId'>): Request {
    const request = this.services.requests.request(created.scope, created.requestId);
    if (request === null) throw new Error('The server holds no such request.');
    return request;
  }

  /** The cards of every open request of the lane, of every generation it holds. */
  openCards(lane: LaneLabel): readonly RequestCard[] {
    return this.services.requests.openCards(lane);
  }

  /*
   * The stand-in caller
   */

  /** A new stand-in caller. No phone path is involved: the test calls the pairing service. */
  newCaller(): StandInCaller {
    callerCount += 1;
    const name = `test-caller-${String(callerCount)}-${Math.random().toString(36).slice(2, 10)}`;
    return {
      handle: CallHandleSchema.parse(name),
      key: this.services.pairing.callerKey(name),
    };
  }

  /**
   * The caller types `code` on its keypad, and the pairing service answers: `ok` when it reserved
   * the code for the caller, else the refusal. Use it to show that a code is refused.
   */
  enterCode(caller: StandInCaller, code: string): ReturnType<PairingService['enterCode']> {
    return this.services.pairing.enterCode(caller.handle, code, caller.key);
  }

  /**
   * A new caller that enters `code` on its keypad: the pairing service reserves the code for it.
   * Fails when pairing refuses the code.
   */
  callerEntersCode(code: string): CallHandle {
    const caller = this.newCaller();
    const entered = this.enterCode(caller, code);
    if (!entered.ok) throw new Error(`Pairing refused the caller's code: ${entered.error}.`);
    return caller.handle;
  }

  /** The caller presses 1 after the store and lane readback: the cashier sees a pending caller. */
  callerConfirms(handle: CallHandle): void {
    const confirmed = this.services.pairing.shopperConfirm(handle);
    if (!confirmed.ok) throw new Error(`Pairing refused the caller's 1: ${confirmed.error}.`);
  }

  /** A caller that enters `code` and confirms the lane: a pending caller for the cashier. */
  pendingCaller(code: string): CallHandle {
    const handle = this.callerEntersCode(code);
    this.callerConfirms(handle);
    return handle;
  }

  /*
   * The fake clock
   */

  /** The app's clock now, in epoch milliseconds. */
  now(): number {
    return this.#app.scheduler.now();
  }

  /**
   * Moves the app's clock forward by `ms`, firing every server timer due on the way and letting
   * the work each one starts settle. The browser's own timers are real and do not move.
   */
  async advance(ms: number): Promise<void> {
    await this.#app.scheduler.advanceByAsync(ms);
  }
}

/** Options of a register page's browser context. */
export interface OpenRegisterOptions {
  /** More options for the browser context; the base URL is always the app under test. */
  readonly contextOptions?: BrowserContextOptions;
}

interface RegisterWorkerFixtures {
  /** The environment the worker's app is built with. */
  readonly appEnv: EnvSource;
  /** The register services of the worker's app. */
  readonly services: RegisterServices;
}

interface RegisterTestFixtures {
  /**
   * Opens a register page in a new browser context of this test, not yet loaded: add any init
   * script to its context first, then call `goto` or `startLane`. Every context it opens is closed
   * when the test ends, and the test fails if any of its pages reached outside the app under test.
   */
  readonly openRegister: (options?: OpenRegisterOptions) => Promise<RegisterPage>;
  /** The server side of the test. */
  readonly server: ServerSide;
}

export const test = base.extend<RegisterTestFixtures, RegisterWorkerFixtures>({
  appEnv: [REGISTER_TEST_ENV, { scope: 'worker', option: true }],

  appUnderTest: [
    async ({ appEnv }, use) => {
      const testApp = await createTestApp({ webRoot: defaultWebRoot(), env: appEnv });
      try {
        if (!testApp.app.webServed) {
          throw new Error(
            'The built web page was not found, so the browser tests cannot run. ' +
              'Run "npm run build" first, then run them again.',
          );
        }
        await use(testApp);
      } finally {
        await testApp.close();
      }
    },
    { scope: 'worker' },
  ],

  services: [
    async ({ appUnderTest }, use) => {
      await use(registerServicesOf(appUnderTest.app.fastify));
    },
    { scope: 'worker' },
  ],

  server: async ({ request, services, appUnderTest }, use) => {
    await use(new ServerSide(request, services, appUnderTest));
  },

  openRegister: async (
    { browser, appUnderTest, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch },
    use,
  ) => {
    const allowed = new URL(appUnderTest.origin).origin;
    const contexts: BrowserContext[] = [];
    const outside: string[] = [];

    const open = async (options: OpenRegisterOptions = {}): Promise<RegisterPage> => {
      const context = await browser.newContext({
        viewport,
        userAgent,
        deviceScaleFactor,
        isMobile,
        hasTouch,
        ...options.contextOptions,
        baseURL: appUnderTest.origin,
      });
      contexts.push(context);
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        const local = url.protocol === 'data:' || url.protocol === 'blob:';
        if (local || url.origin === allowed) {
          await route.continue();
          return;
        }
        // Only the origin is recorded: a full address could carry a query string.
        outside.push(`${route.request().method()} ${url.origin}`);
        await route.abort('blockedbyclient');
      });
      await context.addInitScript(trackPageSockets);
      const page = await context.newPage();
      page.on('websocket', (socket) => {
        const url = new URL(socket.url());
        const origin = `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}`;
        if (origin !== allowed) outside.push(`WEBSOCKET ${origin}`);
      });
      return new RegisterPage(context, page);
    };

    try {
      await use(open);
    } finally {
      for (const context of contexts) await context.close();
    }
    expect(outside, 'a register page made requests outside the server under test').toEqual([]);
  },
});
